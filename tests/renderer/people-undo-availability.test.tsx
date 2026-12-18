// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'
import { PeoplePetsPanel } from '../../src/renderer/src/components/PeoplePetsPanel'

const DOBBY: IdentitySummaryDto = {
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
  photoCount: 2,
  confirmedCount: 2,
  needsReviewCount: 0,
  earliestCaptureDate: null,
  latestCaptureDate: null,
  createdAtMs: 1000,
  updatedAtMs: 1000
}

describe('Authoritative Undo Availability', () => {
  afterEach(() => {
    cleanup()
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('hides Undo immediately after undoing the final undoable action and reflects server canUndo on mount', async () => {
    let undoRemaining = true

    ;(window as unknown as { api: Record<string, unknown> }).api = {
      listIdentities: vi.fn().mockImplementation(async () => ({
        items: [DOBBY],
        totalCount: 1,
        counts: { everyone: 1, people: 0, pets: 1, unnamed: 0, needsReview: 0 },
        canUndo: undoRemaining
      })),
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
      undoPeopleAction: vi.fn().mockImplementation(async () => {
        undoRemaining = false
        return {
          undone: true,
          summary: 'Renamed Dobby',
          canUndo: false
        }
      })
    }

    render(<PeoplePetsPanel sourceCount={1} />)

    // Undo should initially appear because server reported canUndo: true
    await waitFor(() => {
      expect(screen.getByTestId('people-undo-btn')).toBeTruthy()
    })

    // Click Undo once -> server returns canUndo: false -> Undo button must vanish immediately!
    await act(async () => {
      fireEvent.click(screen.getByTestId('people-undo-btn'))
    })

    expect(window.api.undoPeopleAction).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('people-undo-btn')).toBeNull()
    expect(screen.queryByTestId('people-notice-undo-btn')).toBeNull()
  })
})
