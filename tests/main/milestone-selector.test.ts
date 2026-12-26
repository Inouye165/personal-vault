// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  selectWatchThemGrowMilestones,
  type MilestoneCandidate
} from '../../src/main/services/people/milestone-selector'
import type { LifeStoryPhotoDto } from '../../src/shared/validation/people-ipc-schemas'

function makeCandidate(
  id: number,
  date: string | null,
  overrides?: Partial<LifeStoryPhotoDto> & {
    sha?: string | null
    dhash?: string | null
    epochMs?: number | null
  }
): MilestoneCandidate {
  const photo: LifeStoryPhotoDto = {
    observationId: `obs-${id}`,
    fileLocationId: id,
    fileName: `photo_${id}.jpg`,
    originalPath: `C:\\photos\\photo_${id}.jpg`,
    mediaKind: 'photo',
    byteSize: 1000,
    mtimeMs: 1000,
    bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
    assignmentState: 'confirmed',
    isFavorite: false,
    rating: null,
    flag: 'none',
    captureDate: date,
    captureDateDisplay: date,
    dateSource: date ? 'exif' : 'unknown',
    ageMonths: null,
    ageLabel: null,
    lifeStage: null,
    displayWidthPx: 4000,
    displayHeightPx: 3000,
    qualityScore: 0.7,
    detectionConfidence: 0.9,
    ...overrides
  }
  return {
    photo,
    contentSha256: overrides?.sha ?? String(id).padStart(64, '0'),
    perceptualHash: overrides?.dhash ?? null,
    captureEpochMs:
      overrides?.epochMs !== undefined
        ? overrides.epochMs
        : date
          ? Date.parse(`${date}T12:00:00Z`)
          : null
  }
}

describe('Stage 7 — Watch Them Grow Milestone Selector', () => {
  it('selects favorite, picked, high-quality representative photos deterministically and explains why', () => {
    const candidates = [
      makeCandidate(1, '2024-01-10', { qualityScore: 0.5, assignmentState: 'auto_matched' }),
      makeCandidate(2, '2024-01-12', { isFavorite: true, qualityScore: 0.9, flag: 'pick' }),
      makeCandidate(3, '2024-01-15', { flag: 'reject', isFavorite: true }),
      makeCandidate(4, '2024-04-10', { rating: 5, qualityScore: 0.85 })
    ]

    const slots = selectWatchThemGrowMilestones({
      candidates,
      overrides: [],
      hasBirthday: true
    })

    expect(slots).toHaveLength(2)
    expect(slots[0]!.selected.fileLocationId).toBe(2)
    expect(slots[0]!.selectionReason).toContain('Favorite')
    expect(slots[0]!.candidateCount).toBe(2) // rejected photo 3 excluded
    expect(slots[1]!.selected.fileLocationId).toBe(4)
  })

  it('suppresses exact duplicates and near-duplicate bursts across adjacent slots', () => {
    const sharedHash = '0000000000000000'
    const nearHash = '0000000000000001' // Hamming distance 1
    const distinctHash = 'ffffffff00000000'

    const slots = selectWatchThemGrowMilestones({
      candidates: [
        makeCandidate(1, '2024-01-31', {
          dhash: sharedHash,
          epochMs: Date.parse('2024-01-31T23:50:00Z'),
          isFavorite: true
        }),
        makeCandidate(2, '2024-02-01', {
          dhash: nearHash,
          epochMs: Date.parse('2024-02-01T00:10:00Z'),
          qualityScore: 0.95
        }),
        makeCandidate(3, '2024-02-15', {
          dhash: distinctHash,
          epochMs: Date.parse('2024-02-15T12:00:00Z'),
          qualityScore: 0.6
        })
      ],
      overrides: [],
      hasBirthday: false
    })

    expect(slots).toHaveLength(2)
    expect(slots[0]!.selected.fileLocationId).toBe(1)
    expect(slots[1]!.selected.fileLocationId).toBe(3) // skipped burst/near-dup photo 2
  })

  it('honors manual selection overrides and exclusions without deleting library photos', () => {
    const candidates = [
      makeCandidate(1, '2024-01-10', { isFavorite: true }),
      makeCandidate(2, '2024-01-12', { qualityScore: 0.6 }),
      makeCandidate(3, '2024-01-15', { qualityScore: 0.4 })
    ]

    // Exclude photo 1 -> picks 2
    const excluded = selectWatchThemGrowMilestones({
      candidates,
      overrides: [{ slotKey: 'm-2024-01', fileLocationId: 1, overrideKind: 'excluded' }],
      hasBirthday: false
    })
    expect(excluded[0]!.selected.fileLocationId).toBe(2)

    // Manually select photo 3 -> wins with "Chosen by you"
    const overridden = selectWatchThemGrowMilestones({
      candidates,
      overrides: [{ slotKey: 'm-2024-01', fileLocationId: 3, overrideKind: 'selected' }],
      hasBirthday: false
    })
    expect(overridden[0]!.selected.fileLocationId).toBe(3)
    expect(overridden[0]!.isManualOverride).toBe(true)
    expect(overridden[0]!.selectionReason).toBe('Chosen by you')
  })

  it('never places unknown or unreliable-date photos into milestones', () => {
    const slots = selectWatchThemGrowMilestones({
      candidates: [
        makeCandidate(1, null),
        makeCandidate(2, '2020-01-01', { dateSource: 'unreliable_exif' })
      ],
      overrides: [],
      hasBirthday: false
    })
    expect(slots).toEqual([])
  })
})
