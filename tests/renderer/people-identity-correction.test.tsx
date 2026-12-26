// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IdentityCorrectionModal } from '../../src/renderer/src/components/people/IdentityCorrectionModal'
import { findDuplicateNamedIdentity } from '../../src/renderer/src/components/people/people-utils'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'

function makeIdentity(overrides: Partial<IdentitySummaryDto>): IdentitySummaryDto {
  return {
    id: 'id-1',
    kind: 'person',
    species: 'human',
    displayName: 'Dobby',
    isNamed: true,
    birthday: { precision: 'unknown' },
    deathDateIso: null,
    preferredObservationId: null,
    preferredFileLocationId: null,
    preferredBbox: null,
    recognitionEnabled: true,
    isHidden: false,
    isIgnoredUnknown: false,
    photoCount: 221,
    confirmedCount: 1,
    needsReviewCount: 0,
    earliestCaptureDate: null,
    latestCaptureDate: null,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides
  }
}

describe('IdentityCorrectionModal & cross-kind duplicate detection', () => {
  const dobbyPerson = makeIdentity({
    id: 'dobby-person',
    kind: 'person',
    species: 'human',
    displayName: 'Dobby',
    photoCount: 221
  })
  const dobbyDog = makeIdentity({
    id: 'dobby-dog',
    kind: 'pet',
    species: 'dog',
    displayName: 'Dobby',
    photoCount: 353
  })

  beforeEach(() => {
    window.api = {
      previewIdentityMerge: vi.fn(async () => ({
        source: { ...dobbyPerson, aliases: [], relationships: [] },
        target: { ...dobbyDog, aliases: [], relationships: [] },
        isCrossKind: true,
        totalSourceObservations: 2,
        duplicatePhotoCount: 1,
        items: [
          {
            observationId: 'obs-keep',
            fileLocationId: 10,
            fileName: 'dobby_good.jpg',
            bbox: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
            captureDate: '2025-01-01',
            assignmentState: 'confirmed' as const,
            subjectKind: 'human_face' as const,
            alreadyInTarget: false
          },
          {
            observationId: 'obs-dup',
            fileLocationId: 11,
            fileName: 'dobby_shared.jpg',
            bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
            captureDate: '2025-01-02',
            assignmentState: 'auto_matched' as const,
            subjectKind: 'human_face' as const,
            alreadyInTarget: true
          }
        ]
      }))
    } as unknown as typeof window.api
  })

  afterEach(() => {
    Reflect.deleteProperty(window, 'api')
  })

  it('finds same-name matches across Person and Pet without auto-merging', () => {
    const match = findDuplicateNamedIdentity(
      [dobbyDog, dobbyPerson],
      'dobby',
      dobbyPerson.id,
      'person'
    )
    expect(match?.id).toBe('dobby-dog')
    expect(match?.kind).toBe('pet')
  })

  it('supports changing Person to Pet with species selection', async () => {
    const onReclassify = vi.fn(async () => ({ success: true, canUndo: true }))
    const onClose = vi.fn()

    render(
      <IdentityCorrectionModal
        sourceIdentity={dobbyPerson}
        allIdentities={[dobbyPerson, dobbyDog]}
        onReclassify={onReclassify}
        onMerge={vi.fn(async () => ({ success: true }))}
        onClose={onClose}
      />
    )

    fireEvent.click(screen.getByTestId('correction-kind-pet'))
    fireEvent.change(screen.getByTestId('correction-species-select'), { target: { value: 'cat' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('correction-confirm-btn'))
    })

    expect(onReclassify).toHaveBeenCalledWith({
      identityId: 'dobby-person',
      kind: 'pet',
      species: 'cat'
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('allows reviewing photos, showing duplicate badge, and excluding a photo before merging cross-kind identities', async () => {
    const onMerge = vi.fn(async () => ({ success: true, canUndo: true }))
    const onOpenTarget = vi.fn()
    const onClose = vi.fn()

    render(
      <IdentityCorrectionModal
        sourceIdentity={dobbyPerson}
        allIdentities={[dobbyPerson, dobbyDog]}
        onReclassify={vi.fn(async () => ({ success: true }))}
        onMerge={onMerge}
        onOpenTarget={onOpenTarget}
        onClose={onClose}
      />
    )

    expect(screen.getByText('These are the same person or pet.')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('correction-merge-toggle'))
    expect(screen.getByText('Who should these photos belong to?')).toBeInTheDocument()

    await act(async () => {
      fireEvent.change(screen.getByTestId('correction-target-select'), {
        target: { value: 'dobby-dog' }
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('correction-merge-review')).toBeInTheDocument()
    })
    expect(screen.getByTestId('correction-cross-kind-notice')).toBeInTheDocument()
    expect(screen.getByText('Already included')).toBeInTheDocument()

    // Uncheck the duplicate/unwanted observation before confirming merge
    fireEvent.click(screen.getByTestId('merge-review-check-obs-dup'))

    await act(async () => {
      fireEvent.click(screen.getByTestId('correction-confirm-btn'))
    })

    expect(onMerge).toHaveBeenCalledWith({
      sourceIdentityId: 'dobby-person',
      targetIdentityId: 'dobby-dog',
      excludeObservationIds: ['obs-dup'],
      targetKind: 'pet',
      targetSpecies: 'dog'
    })
    expect(onOpenTarget).toHaveBeenCalledWith('dobby-dog')
    expect(onClose).toHaveBeenCalled()
  })
})
