// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MediaViewerModal } from '../../src/renderer/src/components/MediaViewerModal'
import {
  SHOW_FACE_BOXES_KEY,
  SHOW_RECOGNIZED_NAMES_KEY
} from '../../src/renderer/src/hooks/usePeopleDisplayPreferences'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'

const samplePhoto: PhotoItem = {
  id: 42,
  sourceId: 1,
  originalPath: 'D:\\samples\\einstein_1921.jpg',
  fileName: 'einstein_1921.jpg',
  extension: '.jpg',
  category: 'photo',
  discoveryObservationId: 1,
  byteSize: 2048,
  filesystemBirthtimeMs: 1000,
  filesystemMtimeMs: 2000,
  inferredCaptureTimeMs: null,
  firstDiscoveredAtMs: 1000,
  lastSeenAtMs: 2000,
  activeHash: 'a'.repeat(64),
  activeHashVerifiedAtMs: 2000,
  rating: null,
  flag: 'none',
  annotationVersion: 0,
  recognizedSubjects: [
    {
      observationId: 'obs-1',
      identityId: 'id-einstein',
      suggestedIdentityId: null,
      displayName: 'Albert Einstein',
      kind: 'person',
      species: 'human',
      assignmentState: 'confirmed',
      suggestionReason: null
    }
  ]
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MediaViewerModal recognized names & independent box visibility', () => {
  it('shows recognized names automatically with boxes hidden by default, supports independent toggles, and exposes View all photos + Wrong person', async () => {
    const onSelectIdentity = vi.fn()
    const onClose = vi.fn()

    ;(window as unknown as { api: unknown }).api = {
      getOriginalPhoto: vi.fn(async () => ({
        status: 'ready',
        locationId: 42,
        dataUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        width: 800,
        height: 600,
        sourceKind: 'original'
      })),
      getPhotoObservations: vi.fn(async () => ({
        observations: [
          {
            id: 'obs-1',
            fileLocationId: 42,
            contentRevision: 'rev-1',
            subjectKind: 'human_face',
            species: 'human',
            source: 'detected',
            bbox: { x: 0.2, y: 0.1, w: 0.3, h: 0.4 },
            detectionConfidence: 0.99,
            qualityScore: 0.95,
            identityId: 'id-einstein',
            identityName: 'Albert Einstein',
            identityKind: 'person',
            suggestedIdentityId: null,
            suggestedIdentityName: null,
            suggestionScore: 0.99,
            suggestionMargin: 0.5,
            suggestionReason: null,
            assignmentState: 'confirmed',
            clusterId: null,
            isActive: true,
            createdAtMs: 1000,
            updatedAtMs: 1000
          },
          {
            id: 'obs-2',
            fileLocationId: 42,
            contentRevision: 'rev-1',
            subjectKind: 'human_face',
            species: 'human',
            source: 'detected',
            bbox: { x: 0.6, y: 0.1, w: 0.25, h: 0.35 },
            detectionConfidence: 0.9,
            qualityScore: 0.85,
            identityId: null,
            identityName: null,
            identityKind: null,
            suggestedIdentityId: 'id-curie',
            suggestedIdentityName: 'Marie Curie',
            suggestionScore: 0.35,
            suggestionMargin: 0.04,
            suggestionReason: 'Possible match requiring review',
            assignmentState: 'needs_review',
            clusterId: null,
            isActive: true,
            createdAtMs: 1000,
            updatedAtMs: 1000
          }
        ]
      })),
      listIdentities: vi.fn(async () => ({
        items: [],
        total: 0,
        counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
      }))
    }

    render(
      <MediaViewerModal
        open
        items={[samplePhoto]}
        getItemAtIndex={() => samplePhoto}
        totalCount={1}
        currentIndex={0}
        onNavigate={() => {}}
        onClose={onClose}
        onOpenDetails={() => {}}
        onSelectIdentity={onSelectIdentity}
      />
    )

    // Strip appears automatically without clicking any hidden button
    const strip = await screen.findByTestId('viewer-recognized-names-strip')
    expect(strip).toHaveTextContent('Albert Einstein')
    expect(strip).toHaveTextContent('Confirmed')
    expect(strip).toHaveTextContent('Might be Marie Curie?')
    expect(strip).toHaveTextContent('Suggestion')

    // Boxes are hidden by default so photos are unobstructed
    await waitFor(() => expect(screen.getByTestId('photos-original-img')).toBeInTheDocument())
    expect(screen.queryByTestId('viewer-transform-frame')).not.toBeInTheDocument()

    // Toggle boxes ON independently of names
    fireEvent.click(screen.getByTestId('viewer-toggle-people-btn'))
    expect(await screen.findByTestId('viewer-transform-frame')).toBeInTheDocument()
    expect(window.localStorage.getItem(SHOW_FACE_BOXES_KEY)).toBe('true')
    expect(screen.getByTestId('viewer-recognized-names-strip')).toBeInTheDocument()

    // Toggle names OFF independently of boxes
    fireEvent.click(screen.getByTestId('viewer-toggle-names-btn'))
    expect(screen.queryByTestId('viewer-recognized-names-strip')).not.toBeInTheDocument()
    expect(window.localStorage.getItem(SHOW_RECOGNIZED_NAMES_KEY)).toBe('false')
    expect(screen.getByTestId('viewer-transform-frame')).toBeInTheDocument()

    // Turn names back ON and click Edit -> exposes View all photos & Wrong person
    fireEvent.click(screen.getByTestId('viewer-toggle-names-btn'))
    fireEvent.click(await screen.findByTestId('viewer-recognized-edit-obs-1'))
    const actionPanel = await screen.findByTestId('viewer-obs-action-panel')
    expect(actionPanel).toHaveTextContent('Wrong person')
    fireEvent.click(screen.getByTestId('viewer-obs-view-gallery-btn'))
    expect(onClose).toHaveBeenCalled()
    expect(onSelectIdentity).toHaveBeenCalledWith('id-einstein')
  })
})
