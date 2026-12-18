import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PeoplePetsPanel } from '../../src/renderer/src/components/PeoplePetsPanel'
import type { VaultApi } from '../../src/preload/index.d'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'

function makeIdentity(overrides: Partial<IdentitySummaryDto> = {}): IdentitySummaryDto {
  return {
    id: 'id-1',
    kind: 'person',
    species: 'human',
    displayName: null,
    isNamed: false,
    birthday: { precision: 'unknown' },
    deathDateIso: null,
    preferredObservationId: 'obs-1',
    preferredFileLocationId: 101,
    preferredBbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
    recognitionEnabled: true,
    isHidden: false,
    isIgnoredUnknown: false,
    photoCount: 4,
    confirmedCount: 0,
    needsReviewCount: 0,
    earliestCaptureDate: null,
    latestCaptureDate: null,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides
  }
}

function makeBaseApi(initialItems: IdentitySummaryDto[]): VaultApi {
  let items = [...initialItems]
  return {
    listIdentities: vi.fn(async (opts?: { filter?: string }) => {
      const filtered =
        opts?.filter === 'unnamed'
          ? items.filter((i) => !i.isNamed)
          : opts?.filter === 'people'
            ? items.filter((i) => i.kind === 'person')
            : opts?.filter === 'pets'
              ? items.filter((i) => i.kind === 'pet')
              : items
      return {
        items: filtered,
        totalCount: filtered.length,
        counts: {
          everyone: items.length,
          people: items.filter((i) => i.kind === 'person').length,
          pets: items.filter((i) => i.kind === 'pet').length,
          unnamed: items.filter((i) => !i.isNamed).length,
          needsReview: items.filter((i) => i.needsReviewCount > 0).length
        }
      }
    }),
    getIdentityDetail: vi.fn(async (id: string) => {
      const found = items.find((i) => i.id === id) ?? null
      return {
        identity: found ? { ...found, aliases: [], relationships: [] } : null
      }
    }),
    getIdentityPhotos: vi.fn(async (req: { identityId: string }) => {
      const found = items.find((i) => i.id === req.identityId)
      const count = found?.photoCount ?? 0
      const unknownDatePhotos = Array.from({ length: count }, (_, idx) => ({
        fileLocationId: 200 + idx,
        observationId: `obs-${req.identityId}-${idx}`,
        fileName: `photo_${idx}.jpg`,
        originalPath: `D:\\sample\\photo_${idx}.jpg`,
        byteSize: 1000,
        filesystemMtimeMs: 1000,
        sha256: null,
        captureDate: null,
        captureDateDisplay: null,
        dateSource: 'unknown' as const,
        assignmentState: 'auto_matched' as const,
        bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
        species: found?.species ?? 'human',
        identityId: req.identityId,
        suggestedIdentityId: null,
        suggestedIdentityName: null,
        suggestionScore: null
      }))
      return {
        datedPhotos: [],
        unknownDatePhotos,
        totalDatedCount: 0,
        totalUnknownDateCount: unknownDatePhotos.length
      }
    }),
    getPeopleReviewQueue: vi.fn(async () => ({ items: [], totalCount: 0 })),
    updateIdentity: vi.fn(async (req: { identityId: string; displayName?: string | null }) => {
      items = items.map((it) =>
        it.id === req.identityId
          ? {
              ...it,
              displayName: req.displayName ?? it.displayName,
              isNamed: Boolean(req.displayName)
            }
          : it
      )
      const updated = items.find((i) => i.id === req.identityId)!
      return {
        success: true,
        identity: { ...updated, aliases: [], relationships: [] },
        summary: `Named "${updated.displayName}"`
      }
    }),
    mergeIdentities: vi.fn(async (req: { sourceIdentityId: string; targetIdentityId: string }) => {
      const src = items.find((i) => i.id === req.sourceIdentityId)
      items = items
        .filter((i) => i.id !== req.sourceIdentityId)
        .map((i) =>
          i.id === req.targetIdentityId
            ? { ...i, photoCount: i.photoCount + (src?.photoCount ?? 0) }
            : i
        )
      const target = items.find((i) => i.id === req.targetIdentityId)!
      return {
        success: true,
        identity: { ...target, aliases: [], relationships: [] },
        summary: `Merged into ${target.displayName}`
      }
    }),
    assignObservation: vi.fn(async () => ({ success: true, summary: 'Updated tag' })),
    splitObservations: vi.fn(async () => ({ success: true, summary: 'Separated photo' })),
    undoPeopleAction: vi.fn(async () => ({ undone: true, summary: 'Named "Barack Obama"' })),
    getIdentityPortrait: vi.fn(async () => ({
      status: 'ok' as const,
      dataUrl: 'data:image/jpeg;base64,AA=='
    })),
    getThumbnail: vi.fn(async () => ({
      status: 'missing' as const,
      locationId: 1,
      reason: 'none'
    })),
    getPeopleModelStatus: vi.fn(async () => ({
      state: 'ready' as const,
      humanReady: true,
      petReady: true,
      totalBytes: 100,
      downloadedBytes: 100,
      installDir: 'C:\\models',
      executionProvider: 'auto' as const,
      activeProviderDescription: 'CPU',
      error: null,
      details: {
        humanModelLabel: 'YuNet + SFace',
        petModelLabel: 'RT-DETR + DINOv2',
        experimentalPetNote: 'Conservative pet matching'
      }
    })),
    getPeopleIndexProgress: vi.fn(async () => ({
      jobId: 'job-1',
      status: 'completed' as const,
      scopeMode: 'all' as const,
      totalPhotos: 23,
      processedPhotos: 23,
      reusedPhotos: 0,
      analyzedPhotos: 23,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      detectedFaces: 15,
      detectedPets: 12,
      coverageAnalyzed: 23,
      coverageTotalEligible: 23,
      executionProviderUsed: 'cpu',
      errorMessage: null,
      updatedAtMs: 1000
    }))
  } as unknown as VaultApi
}

describe('People & Pets Naming UX Redesign', () => {
  afterEach(() => {
    delete (window as { api?: VaultApi }).api
  })

  it('shows contextual subtitle, hides empty Needs review tab, and supports visible inline card naming with Escape/Enter/Undo', async () => {
    const obama = makeIdentity({ id: 'id-obama', kind: 'person', species: 'human', photoCount: 4 })
    const dobby = makeIdentity({ id: 'id-dobby', kind: 'pet', species: 'dog', photoCount: 3 })
    window.api = makeBaseApi([obama, dobby])

    render(<PeoplePetsPanel sourceCount={1} />)

    await waitFor(() => {
      expect(screen.getByTestId('people-header-subtitle').textContent).toBe(
        'We found 1 person and 1 pet in your photos. Choose a photo to give someone a name.'
      )
    })

    // Needs review filter is hidden when empty
    expect(screen.queryByTestId('people-filter-needs_review')).toBeNull()

    // Every unnamed card shows "Who is this?" and visible "+ Add name"
    expect(screen.getAllByText('Who is this?')).toHaveLength(2)
    const addBtn = screen.getByTestId('people-card-add-name-id-obama')
    expect(addBtn).toBeTruthy()
    // Button must NOT be nested inside another button
    expect(addBtn.closest('button.people-card-btn')).toBeNull()

    // Open inline editor -> input is focused -> Escape cancels cleanly
    fireEvent.click(addBtn)
    const input = screen.getByTestId('people-card-name-input-id-obama') as HTMLInputElement
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('people-card-name-input-id-obama')).toBeNull()

    // Reopen -> blank save button disabled -> enter name -> Enter saves in place without navigating away
    fireEvent.click(screen.getByTestId('people-card-add-name-id-obama'))
    const input2 = screen.getByTestId('people-card-name-input-id-obama') as HTMLInputElement
    expect(
      (screen.getByTestId('people-card-save-btn-id-obama') as HTMLButtonElement).disabled
    ).toBe(true)

    fireEvent.change(input2, { target: { value: 'Barack Obama' } })
    fireEvent.submit(screen.getByTestId('people-card-inline-form-id-obama'))

    await waitFor(() => {
      expect(screen.getByText('Barack Obama')).toBeTruthy()
    })
    // Remained on gallery (detail view not opened) and subtitle updated
    expect(screen.queryByTestId('people-detail-view')).toBeNull()
    expect(screen.getByTestId('people-header-subtitle').textContent).toBe(
      '1 named · 1 still unnamed'
    )
    // Notice bar offers immediate Undo
    expect(screen.getByTestId('people-notice-undo-btn')).toBeTruthy()
  })

  it('prompts for duplicate name confirmation (Combine vs Keep separate vs Cancel)', async () => {
    const existingDobby = makeIdentity({
      id: 'id-dobby-1',
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      isNamed: true,
      photoCount: 3
    })
    const unnamedDog = makeIdentity({
      id: 'id-dobby-2',
      kind: 'pet',
      species: 'dog',
      photoCount: 2
    })
    window.api = makeBaseApi([existingDobby, unnamedDog])

    render(<PeoplePetsPanel sourceCount={1} />)
    await waitFor(() => {
      expect(screen.getByTestId('people-card-add-name-id-dobby-2')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('people-card-add-name-id-dobby-2'))
    fireEvent.change(screen.getByTestId('people-card-name-input-id-dobby-2'), {
      target: { value: 'Dobby' }
    })
    fireEvent.submit(screen.getByTestId('people-card-inline-form-id-dobby-2'))

    await waitFor(() => {
      expect(screen.getByTestId('people-duplicate-name-dialog')).toBeTruthy()
    })
    expect(screen.getByText(/You already have a profile named/i)).toBeTruthy()
    expect(screen.getByText(/Is this the same dog\?/i)).toBeTruthy()

    // Cancel keeps the editor open and does not merge or save
    fireEvent.click(screen.getByTestId('people-dup-cancel-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('people-duplicate-name-dialog')).toBeNull()
    })
    expect(window.api.mergeIdentities).not.toHaveBeenCalled()

    // Re-submit and choose "Yes, combine these photos"
    fireEvent.submit(screen.getByTestId('people-card-inline-form-id-dobby-2'))
    await waitFor(() => {
      expect(screen.getByTestId('people-duplicate-name-dialog')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('people-dup-combine-btn'))

    await waitFor(() => {
      expect(window.api.mergeIdentities).toHaveBeenCalledWith({
        sourceIdentityId: 'id-dobby-2',
        targetIdentityId: 'id-dobby-1'
      })
    })
  })

  it('supports Start naming guided flow and simplified unnamed/named individual detail page', async () => {
    const p1 = makeIdentity({ id: 'id-p1', kind: 'person', species: 'human', photoCount: 4 })
    const p2 = makeIdentity({ id: 'id-p2', kind: 'pet', species: 'cat', photoCount: 2 })
    window.api = makeBaseApi([p1, p2])

    render(<PeoplePetsPanel sourceCount={1} />)
    await waitFor(() => {
      expect(screen.getByTestId('people-start-naming-btn')).toBeTruthy()
    })

    // Start guided naming
    fireEvent.click(screen.getByTestId('people-start-naming-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('people-guided-naming-modal')).toBeTruthy()
    })
    expect(screen.getByTestId('people-guided-progress').textContent).toContain('1 of 2 unnamed')

    // Name first, Save & next -> moves to second
    fireEvent.change(screen.getByTestId('people-guided-name-input'), {
      target: { value: 'Barack Obama' }
    })
    fireEvent.click(screen.getByTestId('people-guided-save-next-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('people-guided-progress').textContent).toContain('2 of 2 unnamed')
    })

    // Done exits without losing saved work
    fireEvent.click(screen.getByTestId('people-guided-done-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('people-guided-naming-modal')).toBeNull()
    })
    expect(screen.getByText('Barack Obama')).toBeTruthy()

    // Open unnamed cat detail page -> shows prominent "Who is this?" naming input directly
    fireEvent.click(screen.getByTestId('people-card-id-p2').querySelector('button')!)
    await waitFor(() => {
      expect(screen.getByTestId('people-detail-unnamed-form')).toBeTruthy()
    })
    fireEvent.change(screen.getByTestId('people-detail-name-input'), {
      target: { value: 'Socks' }
    })
    fireEvent.click(screen.getByTestId('people-detail-save-name-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('people-detail-name').textContent).toBe('Socks')
    })
    // Photo card offers Confirm + "This isn't Socks" + Separate group
    expect(screen.getByTestId('people-confirm-photo-obs-id-p2-0')).toBeTruthy()
    expect(screen.getByTestId('people-reject-photo-obs-id-p2-0').textContent).toBe(
      "This isn't Socks"
    )
  })

  it('ignores stale out-of-order listIdentities responses', async () => {
    const first = makeIdentity({ id: 'id-1', displayName: null, isNamed: false, photoCount: 4 })
    let resolveSlow!: (val: unknown) => void
    const slowPromise = new Promise((r) => {
      resolveSlow = r
    })
    let callCount = 0
    const api = makeBaseApi([first])
    api.listIdentities = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return (await slowPromise) as ReturnType<VaultApi['listIdentities']>
      }
      return {
        items: [{ ...first, displayName: 'Barack Obama', isNamed: true }],
        totalCount: 1,
        counts: { everyone: 1, people: 1, pets: 0, unnamed: 0, needsReview: 0 }
      }
    })
    window.api = api

    render(<PeoplePetsPanel sourceCount={1} />)
    // Change search query to trigger a second listIdentities request before the first resolves
    const searchInput = await screen.findByLabelText('Filter profiles by name')
    fireEvent.change(searchInput, { target: { value: 'Barack' } })

    await waitFor(() => {
      expect(screen.getByText('Barack Obama')).toBeTruthy()
    })

    // Now resolve the stale first request with old unnamed data -> must NOT overwrite Barack Obama
    await act(async () => {
      resolveSlow({
        items: [first],
        totalCount: 1,
        counts: { everyone: 1, people: 1, pets: 0, unnamed: 1, needsReview: 0 }
      })
    })

    expect(screen.getByText('Barack Obama')).toBeTruthy()
  })
})
