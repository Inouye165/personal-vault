// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'
import { IdentityDetailView } from '../../src/renderer/src/components/people/IdentityDetailView'
import { PeoplePetsPanel } from '../../src/renderer/src/components/PeoplePetsPanel'

const DOBBY_EXISTING: IdentitySummaryDto = {
  id: 'id-dobby-1',
  kind: 'pet',
  species: 'dog',
  displayName: 'Dobby',
  isNamed: true,
  birthday: { precision: 'unknown', isoDate: null, year: null, windowDays: null },
  deathDateIso: null,
  preferredObservationId: 'obs-1',
  preferredFileLocationId: 101,
  preferredBbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
  recognitionEnabled: true,
  isHidden: false,
  isIgnoredUnknown: false,
  isPinned: false,
  lastViewedAtMs: null,
  photoCount: 4,
  confirmedCount: 4,
  needsReviewCount: 0,
  earliestCaptureDate: null,
  latestCaptureDate: null,
  createdAtMs: 1000,
  updatedAtMs: 1000
}

const OTHER_PET: IdentitySummaryDto = {
  ...DOBBY_EXISTING,
  id: 'id-buddy-2',
  displayName: 'Buddy',
  preferredObservationId: 'obs-2',
  photoCount: 2,
  confirmedCount: 2
}

describe('Consistent Duplicate-Name Confirmation Across All Paths', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      listIdentities: vi.fn().mockResolvedValue({
        items: [DOBBY_EXISTING, OTHER_PET],
        totalCount: 2,
        counts: { everyone: 2, people: 0, pets: 2, unnamed: 0, needsReview: 0 },
        canUndo: false
      }),
      createIdentity: vi.fn().mockResolvedValue({
        success: true,
        identity: {
          ...OTHER_PET,
          id: 'id-new-3',
          displayName: 'Dobby',
          aliases: [],
          relationships: []
        },
        canUndo: false
      }),
      getIdentityDetail: vi.fn().mockResolvedValue({
        identity: { ...OTHER_PET, aliases: [], relationships: [] }
      }),
      getIdentityPhotos: vi.fn().mockResolvedValue({
        datedPhotos: [],
        unknownDatePhotos: [],
        totalDatedCount: 0,
        totalUnknownDateCount: 0
      }),
      getPeopleReviewQueue: vi.fn().mockResolvedValue({ items: [], totalCount: 0 }),
      getPeopleModelStatus: vi.fn().mockResolvedValue({
        state: 'ready',
        humanReady: true,
        petReady: true,
        totalBytes: 100,
        downloadedBytes: 100,
        installDir: 'D:\\models',
        executionProvider: 'cpu',
        activeProviderDescription: 'CPU',
        error: null,
        details: { humanModelLabel: '', petModelLabel: '', experimentalPetNote: '' }
      }),
      getPeopleIndexProgress: vi.fn().mockResolvedValue(null),
      onPeopleModelStatus: vi.fn(() => () => {}),
      onPeopleIndexProgress: vi.fn(() => () => {}),
      getIdentityPortrait: vi.fn().mockResolvedValue({ status: 'unavailable', dataUrl: null }),
      getThumbnail: vi.fn().mockResolvedValue({ status: 'pending', locationId: 101 }),
      markIdentityViewed: vi.fn().mockResolvedValue({ success: true })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('prompts DuplicateNameDialog on Create a new profile and requires explicit choice before creating same-name identity', async () => {
    render(<PeoplePetsPanel sourceCount={1} />)

    await waitFor(() => {
      expect(screen.getByTestId('people-manage-menu-btn')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('people-manage-menu-btn'))
    fireEvent.click(screen.getByTestId('people-add-profile-btn'))

    const kindSelect = screen.getByLabelText(/^type$/i)
    fireEvent.change(kindSelect, { target: { value: 'pet' } })
    fireEvent.change(screen.getByLabelText(/name \(or leave blank if unknown\)/i), {
      target: { value: 'Dobby' }
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save profile/i }))
    })

    // Must NOT have called createIdentity without user confirmation!
    expect(window.api.createIdentity).not.toHaveBeenCalled()
    expect(screen.getByTestId('people-duplicate-name-dialog')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('people-dup-separate-btn'))
    })
    expect(window.api.createIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: 'Dobby' })
    )
  })

  it('prompts DuplicateNameDialog on Edit profile rename and requires explicit choice before merging or keeping separate', async () => {
    const onUpdateIdentity = vi.fn().mockResolvedValue({ success: true })
    const onMergeIdentities = vi.fn().mockResolvedValue({ success: true })

    render(
      <IdentityDetailView
        detail={{ ...OTHER_PET, aliases: [], relationships: [] }}
        allIdentities={[DOBBY_EXISTING, OTHER_PET]}
        datedPhotos={[]}
        unknownDatePhotos={[]}
        totalDatedCount={0}
        totalUnknownDateCount={0}
        sortOrder="oldest_first"
        confirmedOnly={false}
        photosLoading={false}
        reviewItems={[]}
        canUndo={false}
        onBack={vi.fn()}
        onUndo={vi.fn().mockResolvedValue(undefined)}
        onRefreshAll={vi.fn().mockResolvedValue(undefined)}
        onSetSortOrder={vi.fn()}
        onSetConfirmedOnly={vi.fn()}
        onSubmitName={vi.fn().mockResolvedValue(true)}
        onUpdateIdentity={onUpdateIdentity}
        onAddRelationship={vi.fn().mockResolvedValue(null)}
        onRemoveRelationship={vi.fn().mockResolvedValue(false)}
        onAssignObservation={vi.fn().mockResolvedValue(null)}
        onBulkConfirmObservations={vi.fn().mockResolvedValue(null)}
        onMergeIdentities={onMergeIdentities}
        onSplitObservations={vi.fn().mockResolvedValue(null)}
        onDeleteIdentity={vi.fn().mockResolvedValue(null)}
        onSetPhotoUserDate={vi.fn().mockResolvedValue(null)}
      />
    )

    fireEvent.click(screen.getByTestId('people-edit-profile-btn'))
    fireEvent.change(screen.getByLabelText(/name or nickname/i), { target: { value: 'Dobby' } })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save details/i }))
    })

    expect(onUpdateIdentity).not.toHaveBeenCalled()
    expect(screen.getByTestId('people-duplicate-name-dialog')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('people-dup-combine-btn'))
    })
    expect(onMergeIdentities).toHaveBeenCalledWith({
      sourceIdentityId: OTHER_PET.id,
      targetIdentityId: DOBBY_EXISTING.id
    })
  })

  it('prompts DuplicateNameDialog when splitting photos with a duplicate name', async () => {
    const onSplitObservations = vi.fn().mockResolvedValue({ success: true })

    render(
      <IdentityDetailView
        detail={{ ...OTHER_PET, aliases: [], relationships: [] }}
        allIdentities={[DOBBY_EXISTING, OTHER_PET]}
        datedPhotos={[
          {
            fileLocationId: 102,
            observationId: 'obs-2',
            fileName: 'buddy.jpg',
            originalPath: 'D:\\photos\\buddy.jpg',
            byteSize: 2048,
            filesystemMtimeMs: 1700000000000,
            sha256: null,
            captureDate: '2025-01-01',
            captureDateDisplay: 'Jan 1, 2025',
            dateSource: 'exif',
            assignmentState: 'confirmed',
            bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            species: 'dog',
            identityId: OTHER_PET.id,
            suggestedIdentityId: null,
            suggestedIdentityName: null,
            suggestionScore: null
          }
        ]}
        unknownDatePhotos={[]}
        totalDatedCount={1}
        totalUnknownDateCount={0}
        sortOrder="oldest_first"
        confirmedOnly={false}
        photosLoading={false}
        reviewItems={[]}
        canUndo={false}
        onBack={vi.fn()}
        onUndo={vi.fn().mockResolvedValue(undefined)}
        onRefreshAll={vi.fn().mockResolvedValue(undefined)}
        onSetSortOrder={vi.fn()}
        onSetConfirmedOnly={vi.fn()}
        onSubmitName={vi.fn().mockResolvedValue(true)}
        onUpdateIdentity={vi.fn().mockResolvedValue({ success: true })}
        onAddRelationship={vi.fn().mockResolvedValue(null)}
        onRemoveRelationship={vi.fn().mockResolvedValue(false)}
        onAssignObservation={vi.fn().mockResolvedValue(null)}
        onBulkConfirmObservations={vi.fn().mockResolvedValue(null)}
        onMergeIdentities={vi.fn().mockResolvedValue({ success: true })}
        onSplitObservations={onSplitObservations}
        onDeleteIdentity={vi.fn().mockResolvedValue(null)}
        onSetPhotoUserDate={vi.fn().mockResolvedValue(null)}
      />
    )

    fireEvent.click(screen.getByTestId('people-split-toggle-btn'))
    fireEvent.click(screen.getByRole('checkbox', { name: /move out/i }))
    fireEvent.change(screen.getByPlaceholderText(/optional name for new profile/i), {
      target: { value: 'Dobby' }
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('people-split-submit-btn'))
    })

    expect(onSplitObservations).not.toHaveBeenCalled()
    expect(screen.getByTestId('people-duplicate-name-dialog')).toBeTruthy()
  })
})
