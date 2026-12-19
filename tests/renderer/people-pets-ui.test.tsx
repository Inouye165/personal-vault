import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PeoplePetsPanel } from '../../src/renderer/src/components/PeoplePetsPanel'
import { MediaViewerModal } from '../../src/renderer/src/components/MediaViewerModal'
import type { VaultApi } from '../../src/preload/index.d'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'

function makeIdentity(overrides: Partial<IdentitySummaryDto> = {}): IdentitySummaryDto {
  return {
    id: 'id-dobby',
    kind: 'pet',
    species: 'dog',
    displayName: 'Dobby',
    isNamed: true,
    birthday: { precision: 'exact', isoDate: '2022-04-01' },
    deathDateIso: null,
    preferredObservationId: 'obs-1',
    preferredFileLocationId: 101,
    preferredBbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
    recognitionEnabled: true,
    isHidden: false,
    isIgnoredUnknown: false,
    photoCount: 2,
    confirmedCount: 1,
    needsReviewCount: 1,
    earliestCaptureDate: '2022-06-01T10:00:00Z',
    latestCaptureDate: '2024-01-15T12:00:00Z',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides
  }
}

describe('People & Pets UI (Stage 2)', () => {
  afterEach(() => {
    delete (window as { api?: VaultApi }).api
  })

  it('shows plain-language first-time intro card and Get started action without ML jargon', async () => {
    window.api = {
      listIdentities: vi.fn(async () => ({
        items: [],
        totalCount: 0,
        counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
      })),
      getPeopleModelStatus: vi.fn(async () => ({
        state: 'unprovisioned',
        humanReady: false,
        petReady: false,
        totalBytes: 164906400,
        downloadedBytes: 0,
        installDir: null,
        executionProvider: 'auto',
        activeProviderDescription: null,
        error: null,
        details: {
          humanModelLabel: 'YuNet + SFace',
          petModelLabel: 'RT-DETR + DINOv2',
          experimentalPetNote: 'Conservative pet matching'
        }
      })),
      getPeopleIndexProgress: vi.fn(async () => ({
        jobId: null,
        status: 'idle',
        scopeMode: null,
        totalPhotos: 0,
        processedPhotos: 0,
        reusedPhotos: 0,
        analyzedPhotos: 0,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        detectedFaces: 0,
        detectedPets: 0,
        coverageAnalyzed: 0,
        coverageTotalEligible: 0,
        executionProviderUsed: null,
        errorMessage: null,
        updatedAtMs: 1000
      })),
      downloadPeopleModels: vi.fn(async () => ({
        state: 'downloading',
        humanReady: false,
        petReady: false,
        totalBytes: 164906400,
        downloadedBytes: 1000,
        installDir: null,
        executionProvider: 'auto',
        activeProviderDescription: null,
        error: null,
        details: {
          humanModelLabel: 'YuNet + SFace',
          petModelLabel: 'RT-DETR + DINOv2',
          experimentalPetNote: 'Conservative pet matching'
        }
      }))
    } as unknown as VaultApi

    render(<PeoplePetsPanel sourceCount={1} />)
    await waitFor(() => {
      expect(screen.getByText('Find people and pets in your photos')).toBeTruthy()
    })
    expect(
      screen.getByText(
        'Personal Vault can group photos of the same person or pet. Your photos and recognition information stay on this computer.'
      )
    ).toBeTruthy()
    expect(screen.queryByText(/YuNet/i)).toBeNull()

    const getStartedBtn = screen.getByTestId('people-get-started-btn')
    fireEvent.click(getStartedBtn)
    await waitFor(() => {
      expect(window.api.downloadPeopleModels).toHaveBeenCalledTimes(1)
    })

    // Advanced details reveals technical model summary on demand
    fireEvent.click(screen.getByTestId('people-advanced-toggle'))
    expect(screen.getByText(/YuNet \+ SFace/i)).toBeTruthy()
  })

  it('displays cards, opens individual gallery, separates unknown dates, and handles review actions', async () => {
    const dobby = makeIdentity()
    const assignMock = vi.fn(async () => ({ success: true }))
    const bulkMock = vi.fn(async () => ({ success: true, summary: 'Confirmed 1 photo(s)' }))

    window.api = {
      listIdentities: vi.fn(async () => ({
        items: [dobby],
        totalCount: 1,
        counts: { everyone: 1, people: 0, pets: 1, unnamed: 0, needsReview: 1 }
      })),
      getIdentityDetail: vi.fn(async () => ({
        identity: {
          ...dobby,
          aliases: [{ id: 1, alias: 'Dobbs' }],
          relationships: []
        }
      })),
      getIdentityPhotos: vi.fn(async () => ({
        datedPhotos: [
          {
            fileLocationId: 101,
            observationId: 'obs-1',
            fileName: 'puppy.jpg',
            originalPath: 'D:\\sample\\puppy.jpg',
            byteSize: 1200,
            filesystemMtimeMs: 1000,
            sha256: null,
            captureDate: '2022-06-01T10:00:00Z',
            captureDateDisplay: 'Jun 1, 2022',
            dateSource: 'exif',
            assignmentState: 'confirmed',
            bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
            species: 'dog',
            identityId: 'id-dobby',
            suggestedIdentityId: null,
            suggestedIdentityName: null,
            suggestionScore: null
          }
        ],
        unknownDatePhotos: [
          {
            fileLocationId: 102,
            observationId: 'obs-2',
            fileName: 'scan_old.jpg',
            originalPath: 'D:\\sample\\scan_old.jpg',
            byteSize: 900,
            filesystemMtimeMs: 2000,
            sha256: null,
            captureDate: null,
            captureDateDisplay: null,
            dateSource: 'unknown',
            assignmentState: 'needs_review',
            bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
            species: 'dog',
            identityId: null,
            suggestedIdentityId: 'id-dobby',
            suggestedIdentityName: 'Dobby',
            suggestionScore: 0.72
          }
        ],
        totalDatedCount: 1,
        totalUnknownDateCount: 1
      })),
      getPeopleReviewQueue: vi.fn(async () => ({
        items: [
          {
            observation: {
              id: 'obs-2',
              fileLocationId: 102,
              discoveryObservationId: 2,
              mediaKind: 'photo',
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
              detectionSource: 'auto_detector',
              detectionConfidence: 0.91,
              qualityScore: 0.85,
              identityId: null,
              identityName: null,
              identityKind: null,
              assignmentState: 'needs_review',
              suggestedIdentityId: 'id-dobby',
              suggestedIdentityName: 'Dobby',
              suggestionScore: 0.72,
              suggestionReason: 'Possible match requiring review',
              clusterId: null,
              createdAtMs: 1000,
              updatedAtMs: 1000
            },
            fileName: 'scan_old.jpg',
            originalPath: 'D:\\sample\\scan_old.jpg',
            captureDateDisplay: null
          }
        ],
        totalCount: 1
      })),
      getIdentityPortrait: vi.fn(async () => ({
        status: 'ok',
        dataUrl: 'data:image/jpeg;base64,AA=='
      })),
      getThumbnail: vi.fn(async () => ({ status: 'missing', locationId: 101, reason: 'none' })),
      assignObservation: assignMock,
      bulkConfirmObservations: bulkMock,
      getPeopleModelStatus: vi.fn(async () => ({
        state: 'ready',
        humanReady: true,
        petReady: true,
        totalBytes: 100,
        downloadedBytes: 100,
        installDir: 'C:\\models',
        executionProvider: 'auto',
        activeProviderDescription: null,
        error: null,
        details: {
          humanModelLabel: 'YuNet + SFace',
          petModelLabel: 'RT-DETR + DINOv2',
          experimentalPetNote: 'Conservative pet matching'
        }
      })),
      getPeopleIndexProgress: vi.fn(async () => ({
        jobId: null,
        status: 'idle',
        scopeMode: null,
        totalPhotos: 2,
        processedPhotos: 0,
        reusedPhotos: 0,
        analyzedPhotos: 0,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        detectedFaces: 0,
        detectedPets: 0,
        coverageAnalyzed: 0,
        coverageTotalEligible: 2,
        executionProviderUsed: null,
        errorMessage: null,
        updatedAtMs: 1000
      }))
    } as unknown as VaultApi

    render(<PeoplePetsPanel sourceCount={1} />)

    await waitFor(() => {
      expect(screen.getByTestId('people-card-id-dobby')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('people-card-id-dobby').querySelector('button')!)
    await waitFor(() => {
      expect(screen.getByTestId('people-detail-name').textContent).toBe('Dobby')
    })

    expect(screen.getByTestId('people-dated-photos-section')).toBeTruthy()
    expect(screen.getByTestId('people-unknown-date-photos-section')).toBeTruthy()
    expect(screen.getByText('Yes, this is Dobby')).toBeTruthy()
    const rejectButtons = screen.getAllByText("This isn't Dobby")
    expect(rejectButtons.length).toBeGreaterThanOrEqual(1)

    fireEvent.click(rejectButtons[0]!)
    await waitFor(() => {
      expect(assignMock).toHaveBeenCalledWith({
        observationId: 'obs-2',
        action: 'reject',
        identityId: 'id-dobby'
      })
    })
  })

  it('allows drawing and saving a manual person or pet box in MediaViewerModal', async () => {
    const createManualMock = vi.fn(async () => ({ success: true }))
    window.api = {
      getOriginalPhoto: vi.fn(async () => ({
        status: 'ready',
        locationId: 10,
        dataUrl: 'data:image/jpeg;base64,AA==',
        width: 800,
        height: 600,
        sourceKind: 'original'
      })),
      getPhotoObservations: vi.fn(async () => ({
        fileLocationId: 10,
        observations: []
      })),
      listIdentities: vi.fn(async () => ({
        items: [],
        totalCount: 0,
        counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
      })),
      createManualObservation: createManualMock
    } as unknown as VaultApi

    const photo: PhotoItem = {
      id: 10,
      sourceId: 1,
      originalPath: 'D:\\sample\\rabbit.jpg',
      fileName: 'rabbit.jpg',
      extension: '.jpg',
      category: 'photo',
      mediaKind: 'photo',
      discoveryObservationId: 1,
      byteSize: 500,
      filesystemBirthtimeMs: null,
      filesystemMtimeMs: 1000,
      inferredCaptureTimeMs: null,
      firstDiscoveredAtMs: 1000,
      lastSeenAtMs: 1000,
      activeHash: null,
      activeHashVerifiedAtMs: null,
      rating: null,
      flag: 'none',
      annotationVersion: 0
    }

    render(
      <MediaViewerModal
        open={true}
        items={[photo]}
        getItemAtIndex={() => photo}
        totalCount={1}
        currentIndex={0}
        onNavigate={() => {}}
        onClose={() => {}}
        onOpenDetails={() => {}}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('viewer-manual-tag-btn')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('viewer-manual-tag-btn'))
    const stage = screen.getByTestId('media-viewer-stage')
    const frame = screen.getByTestId('viewer-transform-frame')
    Object.defineProperty(frame, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 })
    })

    fireEvent.mouseDown(stage, { button: 0, clientX: 80, clientY: 60 })
    fireEvent.mouseMove(stage, { clientX: 400, clientY: 360 })
    fireEvent.mouseUp(stage, { clientX: 400, clientY: 360 })

    await waitFor(() => {
      expect(screen.getByTestId('viewer-manual-tag-panel')).toBeTruthy()
    })

    fireEvent.change(screen.getByLabelText('Person or animal type'), {
      target: { value: 'rabbit' }
    })
    fireEvent.change(screen.getByPlaceholderText('Enter a name (or leave blank)'), {
      target: { value: 'Clover' }
    })
    fireEvent.click(screen.getByTestId('viewer-save-manual-tag-btn'))

    await waitFor(() => {
      expect(createManualMock).toHaveBeenCalledWith(
        expect.objectContaining({
          fileLocationId: 10,
          subjectKind: 'pet',
          species: 'rabbit',
          newIdentity: { kind: 'pet', species: 'rabbit', displayName: 'Clover' }
        })
      )
    })
  })
})
