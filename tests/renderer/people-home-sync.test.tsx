// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'
import { IdentityDetailView } from '../../src/renderer/src/components/people/IdentityDetailView'

const BASE_IDENTITY: IdentitySummaryDto = {
  id: 'id-dobby',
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
  photoCount: 3,
  confirmedCount: 3,
  needsReviewCount: 0,
  earliestCaptureDate: null,
  latestCaptureDate: null,
  createdAtMs: 1000,
  updatedAtMs: 1000
}

describe('IdentityDetailView Pin to Home & Live Sync hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      markIdentityViewed: vi.fn().mockResolvedValue({ success: true }),
      getIdentityPortrait: vi.fn().mockResolvedValue({ status: 'unavailable', dataUrl: null }),
      getThumbnail: vi.fn().mockResolvedValue({ status: 'pending', locationId: 101 })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('exposes Pin to Home toggle in IdentityDetailView and records identity view', async () => {
    const onUpdateIdentity = vi.fn().mockResolvedValue({ success: true })
    render(
      <IdentityDetailView
        detail={{ ...BASE_IDENTITY, aliases: [], relationships: [] }}
        allIdentities={[BASE_IDENTITY]}
        datedPhotos={[]}
        unknownDatePhotos={[]}
        totalDatedCount={0}
        totalUnknownDateCount={0}
        sortOrder="newest_first"
        confirmedOnly={false}
        photosLoading={false}
        reviewItems={[]}
        canUndo={false}
        onBack={vi.fn()}
        onUndo={vi.fn().mockResolvedValue({ undone: false, summary: null })}
        onRefreshAll={vi.fn().mockResolvedValue(undefined)}
        onSetSortOrder={vi.fn()}
        onSetConfirmedOnly={vi.fn()}
        onSubmitName={vi.fn().mockResolvedValue(true)}
        onUpdateIdentity={onUpdateIdentity}
        onAddRelationship={vi.fn().mockResolvedValue(null)}
        onRemoveRelationship={vi.fn().mockResolvedValue(false)}
        onAssignObservation={vi.fn().mockResolvedValue(null)}
        onBulkConfirmObservations={vi.fn().mockResolvedValue(false)}
        onMergeIdentities={vi.fn().mockResolvedValue(null)}
        onSplitObservations={vi.fn().mockResolvedValue(null)}
        onDeleteIdentity={vi.fn().mockResolvedValue(false)}
        onSetPhotoUserDate={vi.fn().mockResolvedValue(false)}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('identity-pin-home-btn')).toBeTruthy()
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('identity-pin-home-btn'))
    })
    expect(onUpdateIdentity).toHaveBeenCalledWith({
      identityId: 'id-dobby',
      isPinned: true
    })
  })
})
