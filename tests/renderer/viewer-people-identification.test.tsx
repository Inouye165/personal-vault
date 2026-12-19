// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'
import type {
  IdentityObservationDto,
  IdentitySummaryDto
} from '../../src/shared/validation/people-ipc-schemas'
import { MediaViewerModal } from '../../src/renderer/src/components/MediaViewerModal'

const PHOTO_ITEM: PhotoItem = {
  id: 501,
  sourceId: 1,
  originalPath: 'D:\\photos\\portrait.jpg',
  fileName: 'portrait.jpg',
  extension: '.jpg',
  category: 'photo',
  mediaKind: 'photo',
  discoveryObservationId: 1,
  byteSize: 4096,
  filesystemBirthtimeMs: 1700000000000,
  filesystemMtimeMs: 1700000000000,
  inferredCaptureTimeMs: 1700000000000,
  firstDiscoveredAtMs: 1700000000000,
  lastSeenAtMs: 1700000000000,
  activeHash: 'a'.repeat(64),
  activeHashVerifiedAtMs: 1700000000000,
  rating: null,
  flag: 'none',
  isFavorite: false,
  annotationVersion: 0
}

const OBS_UNNAMED: IdentityObservationDto = {
  id: 'obs-unnamed-1',
  fileLocationId: 501,
  discoveryObservationId: 1,
  mediaKind: 'photo',
  subjectKind: 'pet',
  species: 'dog',
  bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
  detectionSource: 'auto_detector',
  detectionConfidence: 0.95,
  qualityScore: 0.9,
  identityId: 'id-unnamed-dog',
  identityName: null,
  identityKind: 'pet',
  assignmentState: 'auto_matched',
  suggestedIdentityId: null,
  suggestedIdentityName: null,
  suggestionScore: null,
  suggestionReason: null,
  clusterId: 'cl-1',
  createdAtMs: 1000,
  updatedAtMs: 1000
}

const IDENTITY_UNNAMED: IdentitySummaryDto = {
  id: 'id-unnamed-dog',
  kind: 'pet',
  species: 'dog',
  displayName: null,
  isNamed: false,
  birthday: { precision: 'unknown', isoDate: null, year: null, windowDays: null },
  deathDateIso: null,
  preferredObservationId: 'obs-unnamed-1',
  preferredFileLocationId: 501,
  preferredBbox: OBS_UNNAMED.bbox,
  recognitionEnabled: true,
  isHidden: false,
  isIgnoredUnknown: false,
  isPinned: false,
  lastViewedAtMs: null,
  photoCount: 3,
  confirmedCount: 0,
  needsReviewCount: 0,
  earliestCaptureDate: null,
  latestCaptureDate: null,
  createdAtMs: 1000,
  updatedAtMs: 1000
}

const IDENTITY_NAMED_DOBBY: IdentitySummaryDto = {
  ...IDENTITY_UNNAMED,
  id: 'id-named-dobby',
  displayName: 'Dobby',
  isNamed: true,
  photoCount: 4,
  confirmedCount: 4
}

describe('MediaViewerModal People & Pets direct identification', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getOriginalPhoto: vi.fn().mockResolvedValue({
        status: 'ready',
        locationId: 501,
        dataUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        width: 800,
        height: 600,
        mimeType: 'image/png',
        byteSize: 4096,
        sourceKind: 'original',
        notice: null
      }),
      getPhotoAnnotation: vi.fn().mockResolvedValue({ annotation: null }),
      getPhotoMemberships: vi
        .fn()
        .mockResolvedValue({ items: [], totalCount: 0, offset: 0, limit: 50, hasMore: false }),
      listCollections: vi
        .fn()
        .mockResolvedValue({ items: [], totalCount: 0, offset: 0, limit: 50, hasMore: false }),
      getPhotoObservations: vi.fn().mockResolvedValue({
        fileLocationId: 501,
        observations: [OBS_UNNAMED]
      }),
      listIdentities: vi.fn().mockResolvedValue({
        items: [IDENTITY_UNNAMED, IDENTITY_NAMED_DOBBY],
        totalCount: 2,
        counts: { everyone: 2, people: 0, pets: 2, unnamed: 1, needsReview: 0 }
      }),
      updateIdentity: vi.fn().mockResolvedValue({
        success: true,
        identity: {
          ...IDENTITY_UNNAMED,
          displayName: 'Milo',
          isNamed: true,
          aliases: [],
          relationships: []
        },
        canUndo: true
      }),
      assignObservation: vi.fn().mockResolvedValue({
        success: true,
        observation: {
          ...OBS_UNNAMED,
          identityId: null,
          identityName: null,
          assignmentState: 'unknown'
        },
        canUndo: true
      }),
      createManualObservation: vi.fn().mockResolvedValue({ success: true }),
      setPhotoFavorite: vi.fn().mockResolvedValue({
        success: true,
        fileLocationId: 501,
        isFavorite: true,
        favoritedAtMs: 2000
      })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('keeps overlays hidden by default, opens on People & Pets click, names unnamed identity in-place (preserving 9750c8b), removes identification, and toggles Favorite with local saved feedback', async () => {
    const onPeopleUpdated = vi.fn()
    const onFavoriteUpdated = vi.fn()
    render(
      <MediaViewerModal
        open={true}
        items={[PHOTO_ITEM]}
        getItemAtIndex={(i) => (i === 0 ? PHOTO_ITEM : undefined)}
        totalCount={1}
        currentIndex={0}
        onNavigate={vi.fn()}
        onClose={vi.fn()}
        onOpenDetails={vi.fn()}
        onPeopleUpdated={onPeopleUpdated}
        onFavoriteUpdated={onFavoriteUpdated}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('viewer-toggle-people-btn')).toBeTruthy()
    })

    // Bounding boxes must NOT cover the photo automatically on open
    expect(screen.queryByTestId('viewer-people-overlay-layer')).toBeNull()
    expect(screen.getByTestId('viewer-toggle-people-btn').textContent).toMatch(/Show boxes/i)
    // Recognized names strip is visible automatically when showNames is on
    expect(screen.getByTestId('viewer-recognized-names-strip')).toBeTruthy()

    // Toggle boxes ON independently
    fireEvent.click(screen.getByTestId('viewer-toggle-people-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('viewer-people-overlay-layer')).toBeTruthy()
    })

    // Click detected box -> name unnamed identity via updateIdentity (never detaching cluster!)
    fireEvent.click(screen.getByTestId('viewer-obs-box-obs-unnamed-1'))
    const nameInput = screen.getByTestId('viewer-obs-name-input')
    fireEvent.change(nameInput, { target: { value: 'Milo' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('viewer-obs-save-name-btn'))
    })

    expect(window.api.updateIdentity).toHaveBeenCalledWith({
      identityId: 'id-unnamed-dog',
      displayName: 'Milo'
    })
    expect(onPeopleUpdated).toHaveBeenCalled()
    expect(screen.getByTestId('viewer-people-saved-feedback')).toBeTruthy()

    // Click detection box again -> Remove identification calls assignObservation('unassign') without deleting photo
    fireEvent.click(screen.getByTestId('viewer-obs-box-obs-unnamed-1'))
    await act(async () => {
      fireEvent.click(screen.getByTestId('viewer-obs-unassign-btn'))
    })
    expect(window.api.assignObservation).toHaveBeenCalledWith(
      expect.objectContaining({ observationId: 'obs-unnamed-1', action: 'unassign' })
    )

    // Toggle Favorite inside viewer
    await act(async () => {
      fireEvent.click(screen.getByTestId('viewer-favorite-btn'))
    })
    expect(window.api.setPhotoFavorite).toHaveBeenCalledWith({
      fileLocationId: 501,
      isFavorite: true
    })
    expect(onFavoriteUpdated).toHaveBeenCalledWith(501, true)
  })
})
