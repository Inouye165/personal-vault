// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LifeStoryView } from '../../src/renderer/src/components/people/LifeStoryView'
import { ThenAndNowView } from '../../src/renderer/src/components/people/ThenAndNowView'
import { LifeStorySlideshowModal } from '../../src/renderer/src/components/people/LifeStorySlideshowModal'
import type {
  LifeStoryPhotoDto,
  PeopleGetLifeStoryResponse
} from '../../src/shared/validation/people-ipc-schemas'

function makePhoto(
  id: number,
  date: string | null,
  ageLabel: string | null,
  lifeStage: string | null
): LifeStoryPhotoDto {
  return {
    observationId: `obs-${id}`,
    fileLocationId: id,
    fileName: `photo_${id}.jpg`,
    originalPath: `C:\\photos\\photo_${id}.jpg`,
    mediaKind: 'photo',
    byteSize: 1000,
    mtimeMs: 1000,
    bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
    assignmentState: 'confirmed',
    isFavorite: id === 1,
    rating: id === 1 ? 5 : null,
    flag: 'none',
    captureDate: date,
    captureDateDisplay: date,
    dateSource: date ? 'exif' : 'unknown',
    ageMonths: date === '2022-04-01' ? 3 : date === '2024-01-01' ? 24 : null,
    ageLabel,
    lifeStage,
    displayWidthPx: 1600,
    displayHeightPx: 1200,
    qualityScore: 0.85,
    detectionConfidence: 0.95
  }
}

describe('Stage 7 UI — Life Story, Watch Them Grow, Then & Now & Slideshow', () => {
  const p1 = makePhoto(1, '2022-04-01', '3 months old', 'Puppy')
  const p2 = makePhoto(2, '2024-01-01', '2 years old', 'Young adult')
  const p3 = makePhoto(3, null, null, null)

  const mockStory: PeopleGetLifeStoryResponse = {
    identityId: 'dobby-id',
    displayName: 'Dobby',
    kind: 'pet',
    species: 'dog',
    birthday: { precision: 'exact', isoDate: '2022-01-01' },
    preferences: {
      viewMode: 'timeline',
      grouping: 'earliest',
      confirmedOnly: false,
      dateFrom: null,
      dateTo: null,
      ageMinMonths: null,
      ageMaxMonths: null,
      slideshowIntervalMs: 4000,
      slideshowRepeat: false,
      slideshowShowCaptions: true
    },
    datedPhotos: [p1, p2],
    unknownDatePhotos: [p3],
    groups: [{ key: 'earliest', label: 'Earliest to latest', photos: [p1, p2] }],
    milestones: [
      {
        slotKey: 'm-2022-04',
        slotLabel: 'Apr 2022 (3 months old)',
        selected: p1,
        selectionReason: 'Favorite · Clear view',
        isManualOverride: false,
        candidateCount: 2,
        alternatives: [p2]
      }
    ],
    excludedMilestoneFileIds: [],
    gaps: [
      {
        fromDate: '2022-04-01',
        toDate: '2024-01-01',
        daysApart: 640,
        label: 'No dated photos between 2022-04-01 and 2024-01-01'
      }
    ],
    thenAndNowDefault: { thenPhoto: p1, nowPhoto: p2, spanLabel: '1 year, 9 months apart' },
    coverageNotice: null
  }

  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: false,
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    })
    Object.defineProperty(window, 'api', {
      writable: true,
      value: {
        getIdentityLifeStory: vi.fn(async () => mockStory),
        updateLifeStoryPreferences: vi.fn(async () => mockStory.preferences),
        setMilestoneOverride: vi.fn(async () => ({ success: true, canUndo: false })),
        getThumbnail: vi.fn(async () => ({
          status: 'ready',
          dataUrl: 'data:image/png;base64,AA=='
        })),
        getOriginalPhoto: vi.fn(async () => ({
          status: 'ready',
          dataUrl: 'data:image/png;base64,AA=='
        }))
      }
    })
  })

  it('renders Timeline, Watch Them Grow milestones with replace/exclude, and separates Date unknown photos', async () => {
    const onOpenPhoto = vi.fn()
    render(
      <LifeStoryView
        identityId="dobby-id"
        displayName="Dobby"
        confirmedOnly={false}
        onOpenPhoto={onOpenPhoto}
      />
    )

    await waitFor(() => expect(screen.getByTestId('life-story-timeline-view')).toBeTruthy())
    expect(screen.getByTestId('life-story-unknown-section')).toBeTruthy()
    expect(screen.getByText('3 months old')).toBeTruthy()
    expect(screen.getByText('Puppy')).toBeTruthy()

    // Switch to Watch Them Grow
    fireEvent.click(screen.getByTestId('life-story-tab-milestones'))
    expect(screen.getByTestId('life-story-milestones-view')).toBeTruthy()
    expect(screen.getByText('Favorite · Clear view')).toBeTruthy()

    // Open replace alternatives picker
    fireEvent.click(screen.getByTestId('milestone-replace-btn-m-2022-04'))
    expect(screen.getByTestId('milestone-alternatives-m-2022-04')).toBeTruthy()

    // Switch to Then & Now
    fireEvent.click(screen.getByTestId('life-story-tab-then-now'))
    expect(screen.getByTestId('then-now-view')).toBeTruthy()
    expect(screen.getByTestId('then-now-span').textContent).toContain('1 year')
  })

  it('handles single-photo Then & Now gracefully', () => {
    render(
      <ThenAndNowView
        displayName="Dobby"
        datedPhotos={[p1]}
        defaultThenId={p1.fileLocationId}
        defaultNowId={null}
        onOpenPhoto={vi.fn()}
      />
    )
    expect(screen.getByTestId('then-now-single')).toBeTruthy()
  })

  it('supports slideshow keyboard navigation, caption toggle, Escape close, and missing-image fallback', async () => {
    const onClose = vi.fn()
    Object.defineProperty(window, 'api', {
      writable: true,
      value: {
        getOriginalPhoto: vi.fn(async () => {
          throw new Error('file missing')
        }),
        getThumbnail: vi.fn(async () => ({ status: 'error' }))
      }
    })

    render(
      <LifeStorySlideshowModal
        open={true}
        title="Dobby — Life Story"
        photos={[p1, p2]}
        onClose={onClose}
      />
    )

    await waitFor(() => expect(screen.getByTestId('slideshow-unavailable-slide')).toBeTruthy())
    expect(screen.getByTestId('slideshow-caption').textContent).toContain('3 months old')

    fireEvent.click(screen.getByTestId('slideshow-captions-btn'))
    expect(screen.queryByTestId('slideshow-caption')).toBeNull()

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('2 of 2')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
