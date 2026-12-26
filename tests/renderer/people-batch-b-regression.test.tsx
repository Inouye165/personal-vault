import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GuidedNamingModal } from '../../src/renderer/src/components/people/GuidedNamingModal'
import { lookupDuplicateNamedIdentity } from '../../src/renderer/src/components/people/people-utils'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'

function makeIdentity(overrides: Partial<IdentitySummaryDto> = {}): IdentitySummaryDto {
  return {
    id: 'id-1',
    kind: 'person',
    species: 'human',
    displayName: null,
    isNamed: false,
    isHidden: false,
    isPinned: false,
    photoCount: 1,
    needsReviewCount: 0,
    confirmedCount: 0,
    preferredObservationId: null,
    preferredFileLocationId: 1,
    preferredBbox: null,
    recognitionEnabled: true,
    isIgnoredUnknown: false,
    earliestCaptureDate: null,
    latestCaptureDate: null,
    birthday: { precision: 'unknown' },
    deathDateIso: null,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides
  }
}

describe('People & Pets Batch B regression tests (B3.1)', () => {
  it('blocks duplicate rapid submissions inside GuidedNamingModal while saving', async () => {
    let resolveSave!: (ok: boolean) => void
    const onSubmit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve
        })
    )
    render(
      <GuidedNamingModal
        unnamedIdentities={[makeIdentity({ id: 'u-1', displayName: null, isNamed: false })]}
        onSubmitName={onSubmit}
        onClose={vi.fn()}
      />
    )
    fireEvent.change(screen.getByTestId('people-guided-name-input'), {
      target: { value: 'Elena' }
    })
    const form = screen.getByTestId('people-guided-name-input').closest('form')!
    fireEvent.submit(form)
    fireEvent.submit(form)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSave(true)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ id: 'u-1' }), 'Elena')
    })
  })

  it('paginates lookupDuplicateNamedIdentity past 200 items instead of silently truncating', async () => {
    const page1 = Array.from({ length: 200 }, (_, i) =>
      makeIdentity({ id: `p-${i}`, displayName: `Other ${i}`, isNamed: true })
    )
    const page2 = [
      makeIdentity({ id: 'match-201', displayName: 'Elena', isNamed: true, photoCount: 9 })
    ]
    const listIdentities = vi
      .fn()
      .mockResolvedValueOnce({ items: page1, totalCount: 201 })
      .mockResolvedValueOnce({ items: page2, totalCount: 201 })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { listIdentities }
    })

    const dup = await lookupDuplicateNamedIdentity([], 'elena', undefined, 'person')
    expect(listIdentities).toHaveBeenCalledTimes(2)
    expect(dup?.id).toBe('match-201')
  })
})
