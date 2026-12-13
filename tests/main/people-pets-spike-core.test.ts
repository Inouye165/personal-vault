import { describe, expect, it } from 'vitest'
import {
  MS_PER_YEAR,
  computeAgeYears,
  computeBboxIoU,
  computeBirthdayWindow,
  computeEvaluationMetrics,
  computeSimilarityTransform2x3,
  cosineSimilarityNormalized,
  evaluateObservationAgainstIdentities,
  l2NormalizeFloat32,
  matchDetectionsToGroundTruth,
  normalizeBboxToUnit,
  warpRgbBilinear112
} from '../../spikes/people-pets-eval/age-aware-core.mjs'

describe('Stage 1 People & Pets Feasibility Spike — Core Logic', () => {
  describe('l2NormalizeFloat32 and cosineSimilarityNormalized', () => {
    it('normalizes vectors to unit length and computes cosine similarity', () => {
      const a = l2NormalizeFloat32(new Float32Array([3, 4]))
      const b = l2NormalizeFloat32(new Float32Array([6, 8]))
      const c = l2NormalizeFloat32(new Float32Array([-4, 3]))
      expect(a[0]).toBeCloseTo(0.6, 6)
      expect(a[1]).toBeCloseTo(0.8, 6)
      expect(cosineSimilarityNormalized(a, b)).toBeCloseTo(1.0, 6)
      expect(cosineSimilarityNormalized(a, c)).toBeCloseTo(0.0, 6)
    })

    it('rejects empty, zero, or non-finite vectors', () => {
      expect(() => l2NormalizeFloat32(new Float32Array(0))).toThrow(TypeError)
      expect(() => l2NormalizeFloat32(new Float32Array([0, 0]))).toThrow(RangeError)
      expect(() => l2NormalizeFloat32(new Float32Array([1, Number.NaN]))).toThrow(RangeError)
    })
  })

  describe('5-point similarity alignment and normalized bbox coordinates', () => {
    it('recovers identity transform when source landmarks equal standard ArcFace destination points', () => {
      const dstPoints: [number, number][] = [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041]
      ]
      const m = computeSimilarityTransform2x3(dstPoints)
      expect(m[0]).toBeCloseTo(1.0, 4)
      expect(m[1]).toBeCloseTo(0.0, 4)
      expect(m[2]).toBeCloseTo(0.0, 3)
      expect(m[3]).toBeCloseTo(0.0, 4)
      expect(m[4]).toBeCloseTo(1.0, 4)
      expect(m[5]).toBeCloseTo(0.0, 3)
    })

    it('recovers rotation + translation + scale and warps a 112x112 RGB patch accurately', () => {
      const src = new Uint8Array(200 * 200 * 3)
      // Paint a bright white square around (100, 100)
      for (let y = 90; y < 110; y++) {
        for (let x = 90; x < 110; x++) {
          const i = (y * 200 + x) * 3
          src[i] = 255
          src[i + 1] = 255
          src[i + 2] = 255
        }
      }
      // Shift standard points by (+44, +28) so nose tip (56, 72) sits at (100, 100)
      const shifted: [number, number][] = [
        [38.2946 + 44, 51.6963 + 28],
        [73.5318 + 44, 51.5014 + 28],
        [56.0252 + 44, 71.7366 + 28],
        [41.5493 + 44, 92.3655 + 28],
        [70.7299 + 44, 92.2041 + 28]
      ]
      const m = computeSimilarityTransform2x3(shifted)
      const out = warpRgbBilinear112(src, 200, 200, m)
      expect(out.length).toBe(112 * 112 * 3)
      // Nose pixel ~(56, 72) in output should sample (100, 100) -> bright white
      const idx = (72 * 112 + 56) * 3
      expect(out[idx]).toBeGreaterThan(250)
    })

    it('clamps and normalizes bounding boxes cleanly to [0, 1]', () => {
      const box = normalizeBboxToUnit({ x: -10, y: 50, width: 220, height: 100 }, 200, 200)
      expect(box.x).toBe(0)
      expect(box.y).toBe(0.25)
      expect(box.w).toBe(1)
      expect(box.h).toBe(0.5)
    })
  })

  describe('Age-aware reference selection, pre-birth guard, and uncertainty routing', () => {
    const birthdayMs = Date.UTC(2021, 0, 1) // 2021-01-01
    const dobbyId = 'id-dobby'
    const lookalikeId = 'id-lookalike'

    // Unit basis vectors: [v_puppy, v_adult, v_lookalike_nuance]
    const dobbyPuppyRef = l2NormalizeFloat32(new Float32Array([0.95, 0.31, 0]))
    const dobbyAdultRef = l2NormalizeFloat32(new Float32Array([0.31, 0.95, 0]))
    const lookalikeAdultRef = l2NormalizeFloat32(new Float32Array([0.85, 0.25, 0.46]))

    const identities = [
      {
        id: dobbyId,
        name: 'Dobby',
        species: 'dog',
        birthday: { precision: 'exact' as const, isoDate: '2021-01-01' },
        references: [
          {
            observationId: 'ref-dobby-6m',
            vector: dobbyPuppyRef,
            captureTimeMs: birthdayMs + 0.5 * MS_PER_YEAR,
            dateReliability: 'reliable_exif' as const
          },
          {
            observationId: 'ref-dobby-4y',
            vector: dobbyAdultRef,
            captureTimeMs: birthdayMs + 4.0 * MS_PER_YEAR,
            dateReliability: 'reliable_exif' as const
          }
        ]
      },
      {
        id: lookalikeId,
        name: 'Barnaby',
        species: 'dog',
        birthday: { precision: 'exact' as const, isoDate: '2017-01-01' }, // 4 years older
        references: [
          {
            observationId: 'ref-barnaby-puppy',
            vector: lookalikeAdultRef,
            captureTimeMs: Date.UTC(2017, 6, 1), // Barnaby's puppy photo (at 2021 query, Barnaby is 4.5y!)
            dateReliability: 'reliable_exif' as const
          }
        ]
      }
    ]

    it('uses age-relevant references as supporting evidence to distinguish visually similar dogs', () => {
      // Query taken in mid-2021 when Dobby was ~6 months old and Barnaby was ~4.5 years old.
      // Visual similarity to Barnaby's old puppy ref is slightly higher than to Dobby@6m,
      // and age-matched reference evidence (Dobby@6m vs Barnaby@6m queried at 4.5y) tips Dobby ahead.
      const queryVec = l2NormalizeFloat32(new Float32Array([0.92, 0.29, 0.25]))
      const result = evaluateObservationAgainstIdentities(
        {
          observationId: 'obs-1',
          species: 'dog',
          vector: queryVec,
          captureTimeMs: birthdayMs + 0.52 * MS_PER_YEAR,
          dateReliability: 'reliable_exif',
          rejectedIdentityIds: []
        },
        identities,
        { autoThreshold: 0.85, reviewThreshold: 0.6, marginThreshold: 0.03 }
      )

      expect(result.bestCandidate?.identityId).toBe(dobbyId)
      expect(result.bestCandidate?.ageMatchedReferenceId).toBe('ref-dobby-6m')
    })

    it('suppresses automatic identification when a reliable capture date precedes a confirmed birthday', () => {
      const result = evaluateObservationAgainstIdentities(
        {
          observationId: 'obs-prebirth',
          species: 'dog',
          vector: dobbyPuppyRef, // exact visual match to Dobby
          captureTimeMs: Date.UTC(2019, 5, 1), // 1.5 years BEFORE Dobby's confirmed 2021-01-01 birthday
          dateReliability: 'reliable_exif',
          rejectedIdentityIds: []
        },
        [identities[0]!],
        { autoThreshold: 0.7, reviewThreshold: 0.5, marginThreshold: 0.05 }
      )

      expect(result.decision).not.toBe('auto_matched')
      expect(result.bestCandidate?.preBirthConflict).toBe(true)
      expect(result.decision).toBe('needs_review')
    })

    it('does NOT exclude a match on pre-birth when capture date is missing or unreliable', () => {
      const result = evaluateObservationAgainstIdentities(
        {
          observationId: 'obs-scan-wrong-clock',
          species: 'dog',
          vector: dobbyAdultRef,
          captureTimeMs: Date.UTC(2005, 0, 1),
          dateReliability: 'unreliable_camera_clock',
          rejectedIdentityIds: []
        },
        [identities[0]!],
        { autoThreshold: 0.7, reviewThreshold: 0.5, marginThreshold: 0.05 }
      )

      expect(result.bestCandidate?.preBirthConflict).toBe(false)
      expect(result.decision).toBe('auto_matched')
    })

    it('respects persistent rejectedIdentityIds and routes competing identities to needs_review', () => {
      const rejectedResult = evaluateObservationAgainstIdentities(
        {
          observationId: 'obs-rejected',
          species: 'dog',
          vector: dobbyAdultRef,
          captureTimeMs: birthdayMs + 4.1 * MS_PER_YEAR,
          dateReliability: 'reliable_exif',
          rejectedIdentityIds: [dobbyId]
        },
        identities,
        { autoThreshold: 0.7, reviewThreshold: 0.5, marginThreshold: 0.05 }
      )
      expect(rejectedResult.candidates.some((c) => c.identityId === dobbyId)).toBe(false)

      // Ambiguous query equidistant between two identities -> needs_review, not auto_matched
      const idA = {
        id: 'a',
        name: 'A',
        species: 'human',
        birthday: { precision: 'unknown' as const },
        references: [
          {
            observationId: 'ra',
            vector: l2NormalizeFloat32(new Float32Array([1, 0, 0])),
            captureTimeMs: null,
            dateReliability: 'unknown' as const
          }
        ]
      }
      const idB = {
        id: 'b',
        name: 'B',
        species: 'human',
        birthday: { precision: 'unknown' as const },
        references: [
          {
            observationId: 'rb',
            vector: l2NormalizeFloat32(new Float32Array([0.99, 0.14, 0])),
            captureTimeMs: null,
            dateReliability: 'unknown' as const
          }
        ]
      }
      const ambiguous = evaluateObservationAgainstIdentities(
        {
          observationId: 'obs-ambig',
          species: 'human',
          vector: l2NormalizeFloat32(new Float32Array([0.998, 0.07, 0])),
          captureTimeMs: null,
          dateReliability: 'unknown',
          rejectedIdentityIds: []
        },
        [idA, idB],
        { autoThreshold: 0.8, reviewThreshold: 0.5, marginThreshold: 0.05 }
      )
      expect(ambiguous.decision).toBe('needs_review')
    })

    it('computes age and birthday windows accurately for exact, approximate, and year precision', () => {
      const exactWin = computeBirthdayWindow({ precision: 'exact', isoDate: '2021-03-15' })
      expect(exactWin).not.toBeNull()
      expect(exactWin!.minMs).toBe(exactWin!.maxMs)

      const yearWin = computeBirthdayWindow({ precision: 'year', year: 2021 })
      expect(yearWin).not.toBeNull()
      expect(new Date(yearWin!.minMs).toISOString().startsWith('2021-01-01')).toBe(true)
      expect(new Date(yearWin!.maxMs).toISOString().startsWith('2021-12-31')).toBe(true)

      const age = computeAgeYears(
        { precision: 'exact', isoDate: '2020-01-01' },
        Date.UTC(2022, 0, 1)
      )
      expect(age?.minYears).toBeCloseTo(2.0, 2)
      expect(age?.isApproximate).toBe(false)
    })
  })

  describe('computeEvaluationMetrics', () => {
    it('computes precision, recall, FAR, FRR, false merges, false splits, coverage, and review workload', () => {
      const metrics = computeEvaluationMetrics([
        // True known match, auto-matched
        { groundTruthId: 'dobby', predictedId: 'dobby', decision: 'auto_matched' },
        // False acceptance of wrong known identity
        { groundTruthId: 'molly', predictedId: 'dobby', decision: 'auto_matched' },
        // False rejection (known routed to review)
        { groundTruthId: 'dobby', predictedId: 'dobby', decision: 'needs_review' },
        // Unknown correctly rejected as unknown
        { groundTruthId: null, predictedId: null, decision: 'unknown' },
        // Unknown falsely accepted as known
        { groundTruthId: null, predictedId: 'charlotte', decision: 'auto_matched' }
      ])

      expect(metrics.knownTotal).toBe(3)
      expect(metrics.unknownTotal).toBe(2)
      expect(metrics.autoMatchedKnownCorrect).toBe(1)
      expect(metrics.autoPrecision).toBeCloseTo(1 / 3, 4) // 1 correct out of 3 auto_matched
      expect(metrics.autoRecallOnKnown).toBeCloseTo(1 / 3, 4)
      expect(metrics.falseAcceptanceRate).toBeCloseTo(2 / 5, 4) // 2 wrong auto_matched out of 5 queries
      expect(metrics.unknownFalseAcceptRate).toBeCloseTo(0.5, 4)
      expect(metrics.reviewWorkloadRate).toBeCloseTo(1 / 5, 4)
    })
  })

  describe('Identity-blind spatial ground-truth matching (Stage 1 correction)', () => {
    it('computes normalized bbox IoU accurately', () => {
      const a = { x: 0.1, y: 0.1, w: 0.4, h: 0.4 }
      const b = { x: 0.3, y: 0.1, w: 0.4, h: 0.4 }
      // Intersection: 0.2 * 0.4 = 0.08; Union: 0.16 + 0.16 - 0.08 = 0.24
      expect(computeBboxIoU(a, b)).toBeCloseTo(1 / 3, 5)
      expect(computeBboxIoU(a, { x: 0.6, y: 0.6, w: 0.2, h: 0.2 })).toBe(0)
    })

    it('performs one-to-one spatial matching and scores duplicates, missed GTs, and unexpected detections', () => {
      const gtRegions = [
        { identityId: 'barack_obama', species: 'human', bbox: { x: 0.6, y: 0.2, w: 0.1, h: 0.2 } },
        {
          identityId: 'michelle_obama',
          species: 'human',
          bbox: { x: 0.27, y: 0.19, w: 0.1, h: 0.2 }
        },
        { identityId: 'missed_person', species: 'human', bbox: { x: 0.85, y: 0.2, w: 0.1, h: 0.2 } }
      ]
      const detections = [
        // Duplicate/higher-conf detection near Michelle
        { bbox: { x: 0.275, y: 0.192, w: 0.1, h: 0.2 }, species: 'human', confidence: 0.94 },
        // Second overlapping detection on Michelle -> must be scored as duplicate_detection, NOT matched to missed_person
        { bbox: { x: 0.28, y: 0.195, w: 0.09, h: 0.19 }, species: 'human', confidence: 0.88 },
        // Detection near Barack
        { bbox: { x: 0.602, y: 0.203, w: 0.098, h: 0.2 }, species: 'human', confidence: 0.93 },
        // Unexpected/unknown person (e.g., Malia)
        { bbox: { x: 0.39, y: 0.25, w: 0.09, h: 0.19 }, species: 'human', confidence: 0.92 }
      ]

      const res = matchDetectionsToGroundTruth(detections, gtRegions, 0.3)
      expect(res.matched).toHaveLength(2)
      expect(res.matched.map((m) => m.gt.identityId).sort()).toEqual([
        'barack_obama',
        'michelle_obama'
      ])
      expect(res.missedGroundTruth).toHaveLength(1)
      expect(res.missedGroundTruth[0]!.identityId).toBe('missed_person')
      expect(res.duplicateDetections).toHaveLength(1)
      expect(res.duplicateDetections[0]!.detectionIndex).toBe(1)
      expect(res.unexpectedDetections).toHaveLength(1)
      expect(res.unexpectedDetections[0]!.detectionIndex).toBe(3)
    })

    it('matches multiple animals independently without collapsing to first observation', () => {
      const gtRegions = [
        { identityId: 'dog_left', species: 'dog', bbox: { x: 0.05, y: 0.4, w: 0.6, h: 0.5 } },
        { identityId: 'dog_right', species: 'dog', bbox: { x: 0.35, y: 0.2, w: 0.6, h: 0.5 } }
      ]
      const detections = [
        { bbox: { x: 0.36, y: 0.22, w: 0.58, h: 0.49 }, species: 'dog', confidence: 0.96 },
        { bbox: { x: 0.06, y: 0.41, w: 0.59, h: 0.49 }, species: 'dog', confidence: 0.95 }
      ]
      const res = matchDetectionsToGroundTruth(detections, gtRegions, 0.3)
      expect(res.matched).toHaveLength(2)
      expect(res.missedGroundTruth).toHaveLength(0)
      expect(res.duplicateDetections).toHaveLength(0)
      expect(res.unexpectedDetections).toHaveLength(0)
    })
  })
})
