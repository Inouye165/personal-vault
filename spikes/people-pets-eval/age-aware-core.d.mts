export const MS_PER_DAY: number
export const MS_PER_YEAR: number
export const ARCFACE_112_DST_POINTS: readonly [number, number][]

export type BirthdayPrecision = 'exact' | 'approximate' | 'year' | 'unknown'

export interface BirthdaySpec {
  readonly precision: BirthdayPrecision
  readonly isoDate?: string
  readonly year?: number
  readonly windowDays?: number
}

export type DateReliability =
  'reliable_exif' | 'user_verified' | 'approximate_user' | 'unreliable_camera_clock' | 'unknown'

export interface ReferenceObservation {
  readonly observationId: string
  readonly vector: Float32Array
  readonly captureTimeMs: number | null
  readonly dateReliability: DateReliability
}

export interface IdentityProfile {
  readonly id: string
  readonly name: string
  readonly species?: string
  readonly birthday: BirthdaySpec
  readonly references: readonly ReferenceObservation[]
}

export interface QueryObservation {
  readonly observationId: string
  readonly species?: string
  readonly vector: Float32Array
  readonly captureTimeMs: number | null
  readonly dateReliability: DateReliability
  readonly rejectedIdentityIds?: readonly string[]
}

export interface MatchCandidate {
  readonly identityId: string
  readonly name: string
  readonly rawVisualScore: number
  readonly combinedScore: number
  readonly bestReferenceId: string
  readonly ageMatchedReferenceId: string
  readonly preBirthConflict: boolean
}

export interface MatchEvaluationResult {
  readonly decision: 'auto_matched' | 'needs_review' | 'unknown'
  readonly bestCandidate: MatchCandidate | null
  readonly secondCandidate: MatchCandidate | null
  readonly candidates: readonly MatchCandidate[]
}

export interface EvalRecord {
  readonly groundTruthId: string | null
  readonly predictedId: string | null
  readonly decision: 'auto_matched' | 'needs_review' | 'unknown'
}

export interface EvaluationMetrics {
  readonly totalQueries: number
  readonly knownTotal: number
  readonly unknownTotal: number
  readonly autoMatchedTotal: number
  readonly autoMatchedKnownCorrect: number
  readonly autoMatchedWrongKnown: number
  readonly autoMatchedUnknownFalseAccept: number
  readonly reviewTotal: number
  readonly reviewKnownContainsCorrect: number
  readonly unknownDecisionTotal: number
  readonly knownMissedAsUnknown: number
  readonly unknownCorrectlyRejected: number
  readonly autoPrecision: number
  readonly autoRecallOnKnown: number
  readonly top1WithReviewRecallOnKnown: number
  readonly falseAcceptanceRate: number
  readonly falseRejectionRate: number
  readonly unknownFalseAcceptRate: number
  readonly autoCoverageOnKnown: number
  readonly reviewWorkloadRate: number
}

export function l2NormalizeFloat32(vec: Float32Array): Float32Array
export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number
export function computeSimilarityTransform2x3(
  srcPoints: readonly [number, number][],
  dstPoints?: readonly [number, number][]
): number[]
export function warpRgbBilinear112(
  srcRgb: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  matrix2x3: readonly number[]
): Uint8Array
export interface NormalizedBbox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface GroundTruthRegion {
  readonly identityId: string | null
  readonly species?: string
  readonly bbox: NormalizedBbox
}

export interface SpatialMatchItem<
  TDet = { readonly bbox: NormalizedBbox; readonly species?: string; readonly confidence?: number }
> {
  readonly detectionIndex: number
  readonly detection: TDet
  readonly gtIndex: number
  readonly gt: GroundTruthRegion
  readonly iou: number
}

export interface SpatialMatchResult<
  TDet = { readonly bbox: NormalizedBbox; readonly species?: string; readonly confidence?: number }
> {
  readonly matched: readonly SpatialMatchItem<TDet>[]
  readonly missedGroundTruth: readonly GroundTruthRegion[]
  readonly duplicateDetections: readonly {
    readonly detectionIndex: number
    readonly detection: TDet
    readonly overlappedGt: GroundTruthRegion
    readonly iou: number
  }[]
  readonly unexpectedDetections: readonly {
    readonly detectionIndex: number
    readonly detection: TDet
  }[]
}

export function normalizeBboxToUnit(
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  imageWidth: number,
  imageHeight: number
): NormalizedBbox
export function computeBboxIoU(a: NormalizedBbox, b: NormalizedBbox): number
export function matchDetectionsToGroundTruth<
  TDet extends {
    readonly bbox: NormalizedBbox
    readonly species?: string
    readonly confidence?: number
  }
>(
  detections: readonly TDet[],
  groundTruthRegions: readonly GroundTruthRegion[],
  iouThreshold?: number
): SpatialMatchResult<TDet>
export function computeBirthdayWindow(
  birthday: BirthdaySpec | null | undefined
): { readonly minMs: number; readonly maxMs: number; readonly isApproximate: boolean } | null
export function computeAgeYears(
  birthday: BirthdaySpec | null | undefined,
  captureTimeMs: number | null | undefined
): {
  readonly minYears: number
  readonly maxYears: number
  readonly midYears: number
  readonly isApproximate: boolean
} | null
export function evaluateObservationAgainstIdentities(
  observation: QueryObservation,
  identities: readonly IdentityProfile[],
  options?: {
    readonly autoThreshold?: number
    readonly reviewThreshold?: number
    readonly marginThreshold?: number
    readonly ageBoostWeight?: number
    readonly preBirthGraceDays?: number
  }
): MatchEvaluationResult
export function computeEvaluationMetrics(records: readonly EvalRecord[]): EvaluationMetrics
