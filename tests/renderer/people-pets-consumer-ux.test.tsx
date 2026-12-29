// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PeoplePetsPanel } from '../../src/renderer/src/components/PeoplePetsPanel'
import { PeopleCard } from '../../src/renderer/src/components/people/PeopleCard'
import { GuidedNamingModal } from '../../src/renderer/src/components/people/GuidedNamingModal'
import { DuplicateNameDialog } from '../../src/renderer/src/components/people/DuplicateNameDialog'
import { IdentityCorrectionModal } from '../../src/renderer/src/components/people/IdentityCorrectionModal'
import { MediaViewerModal } from '../../src/renderer/src/components/MediaViewerModal'
import type { VaultApi } from '../../src/preload/index.d'
import type { IdentitySummaryDto } from '../../src/shared/validation/people-ipc-schemas'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'

function makeIdentity(overrides: Partial<IdentitySummaryDto> = {}): IdentitySummaryDto {
  return {
    id: 'id-dobby',
    kind: 'pet',
    species: 'dog',
    displayName: 'Dobby',
    isNamed: true,
    birthday: { precision: 'unknown' },
    deathDateIso: null,
    preferredObservationId: 'obs-dobby',
    preferredFileLocationId: 101,
    preferredBbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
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
    updatedAtMs: 1000,
    ...overrides
  }
}

function makePeopleApi(
  initialItems: IdentitySummaryDto[],
  modelState: 'missing' | 'ready' = 'missing'
): VaultApi {
  let items = [...initialItems]
  return {
    listIdentities: vi.fn(async () => ({
      items,
      totalCount: items.length,
      counts: {
        everyone: items.length,
        people: items.filter((i) => i.kind === 'person').length,
        pets: items.filter((i) => i.kind === 'pet').length,
        unnamed: items.filter((i) => !i.isNamed).length,
        needsReview: items.filter((i) => i.needsReviewCount > 0).length
      }
    })),
    getIdentityDetail: vi.fn(async (id: string) => {
      const found = items.find((i) => i.id === id) ?? null
      return {
        identity: found ? { ...found, aliases: [], relationships: [] } : null
      }
    }),
    getIdentityPhotos: vi.fn(async () => ({
      datedPhotos: [],
      unknownDatePhotos: [],
      totalDatedCount: 0,
      totalUnknownDateCount: 0
    })),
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
        summary: `Saved ${updated.displayName}`
      }
    }),
    mergeIdentities: vi.fn(async (req: { sourceIdentityId: string; targetIdentityId: string }) => {
      const target = items.find((i) => i.id === req.targetIdentityId)!
      items = items.filter((i) => i.id !== req.sourceIdentityId)
      return {
        success: true,
        identity: { ...target, aliases: [], relationships: [] },
        summary: `Combined into ${target.displayName}`
      }
    }),
    getPeopleModelStatus: vi.fn(async () => ({
      state: modelState,
      humanReady: modelState === 'ready',
      petReady: modelState === 'ready',
      downloadedBytes: modelState === 'ready' ? 157_000_000 : 0,
      totalBytes: 157_000_000,
      executionProvider: 'cpu' as const,
      error: null,
      details: {
        humanModelLabel: 'Face Detection + Recognition',
        petModelLabel: 'Pet Detection + Features',
        experimentalPetNote: 'Conservative pet matching.'
      }
    })),
    getPeopleIndexProgress: vi.fn(async () => ({
      status: 'completed' as const,
      processedPhotos: 10,
      totalPhotos: 10,
      detectedFaces: 0,
      detectedPets: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      coverageAnalyzed: 10,
      coverageTotalEligible: 10,
      executionProviderUsed: 'cpu',
      errorMessage: null
    })),
    onPeopleModelStatus: vi.fn(() => () => {}),
    onPeopleIndexProgress: vi.fn(() => () => {})
  } as unknown as VaultApi
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('People & Pets consumer UX (B6)', () => {
  it('matches empty-state instruction copy to the exact visible button label (Get started vs Look for people & pets)', async () => {
    window.api = makePeopleApi([], 'missing')
    const { unmount } = render(<PeoplePetsPanel sourceCount={1} />)

    const emptyNotice = await screen.findByTestId('people-empty-filter-notice')
    expect(screen.getByTestId('people-scan-photos-btn')).toHaveTextContent('Get started')
    expect(emptyNotice).toHaveTextContent('Click "Get started" above')
    expect(emptyNotice).not.toHaveTextContent('Click "Look for people & pets" above')
    unmount()

    window.api = makePeopleApi([], 'ready')
    render(<PeoplePetsPanel sourceCount={1} />)
    const readyNotice = await screen.findByTestId('people-empty-filter-notice')
    expect(screen.getByTestId('people-scan-photos-btn')).toHaveTextContent('Look for people & pets')
    expect(readyNotice).toHaveTextContent('Click "Look for people & pets" above')
  })

  it('prevents duplicate submissions on rapid double-clicks across PeopleCard, GuidedNamingModal, DuplicateNameDialog, and IdentityCorrectionModal', async () => {
    const deferredResolvers: Array<(v: boolean) => void> = []
    const onSubmitName = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          deferredResolvers.push(resolve)
        })
    )

    const molly = makeIdentity({
      id: 'id-molly',
      displayName: null,
      isNamed: false,
      confirmedCount: 0,
      needsReviewCount: 0
    })

    // PeopleCard double-click guard
    const { unmount: unmountCard } = render(
      <PeopleCard
        identity={molly}
        mergeMode={false}
        isSelectedForMerge={false}
        onOpenOrToggleMerge={vi.fn()}
        onSubmitName={onSubmitName}
      />
    )
    fireEvent.click(screen.getByTestId('people-card-add-name-id-molly'))
    fireEvent.change(screen.getByTestId('people-card-name-input-id-molly'), {
      target: { value: 'Molly' }
    })
    const cardForm = screen.getByTestId('people-card-inline-form-id-molly')
    fireEvent.submit(cardForm)
    fireEvent.submit(cardForm)
    expect(onSubmitName).toHaveBeenCalledTimes(1)
    deferredResolvers[0]?.(true)
    await waitFor(() => expect(screen.queryByTestId('people-card-inline-form-id-molly')).toBeNull())
    unmountCard()

    // GuidedNamingModal double-click guard
    const guidedSubmit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          deferredResolvers.push(resolve)
        })
    )
    const { unmount: unmountGuided } = render(
      <GuidedNamingModal
        unnamedIdentities={[molly]}
        onSubmitName={guidedSubmit}
        onClose={vi.fn()}
      />
    )
    fireEvent.change(screen.getByTestId('people-guided-name-input'), {
      target: { value: 'Charlotte' }
    })
    const guidedForm = screen.getByTestId('people-guided-name-input').closest('form')!
    fireEvent.submit(guidedForm)
    fireEvent.submit(guidedForm)
    expect(guidedSubmit).toHaveBeenCalledTimes(1)
    deferredResolvers[1]?.(true)
    unmountGuided()

    // DuplicateNameDialog double-click guard
    const combineResolvers: Array<() => void> = []
    const onCombine = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          combineResolvers.push(resolve)
        })
    )
    const pumpkin = makeIdentity({ id: 'id-pumpkin', displayName: 'Pumpkin', species: 'cat' })
    const { unmount: unmountDup } = render(
      <DuplicateNameDialog
        proposedName="Pumpkin"
        sourceIdentity={molly}
        existingIdentity={pumpkin}
        onCombine={onCombine}
        onKeepSeparate={vi.fn(async () => {})}
        onCancel={vi.fn()}
      />
    )
    const combineBtn = screen.getByTestId('people-dup-combine-btn')
    fireEvent.click(combineBtn)
    fireEvent.click(combineBtn)
    expect(onCombine).toHaveBeenCalledTimes(1)
    combineResolvers[0]?.()
    unmountDup()

    // IdentityCorrectionModal double-click guard
    const mergeResolvers: Array<() => void> = []
    const onMerge = vi.fn(
      () =>
        new Promise<{ success: boolean; summary: string }>((resolve) => {
          mergeResolvers.push(() => resolve({ success: true, summary: 'Merged' }))
        })
    )
    const ron = makeIdentity({ id: 'id-ron', kind: 'person', species: 'human', displayName: 'Ron' })
    const trisha = makeIdentity({
      id: 'id-trisha',
      kind: 'person',
      species: 'human',
      displayName: 'Trisha'
    })
    render(
      <IdentityCorrectionModal
        sourceIdentity={ron}
        allIdentities={[ron, trisha]}
        initialMergeMode
        initialTargetId="id-trisha"
        onReclassify={vi.fn(async () => null)}
        onMerge={onMerge}
        onClose={vi.fn()}
      />
    )
    const confirmBtn = screen.getByTestId('correction-confirm-btn')
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(onMerge).toHaveBeenCalledTimes(1)
    await act(async () => {
      mergeResolvers[0]?.()
    })
  })

  it('distinguishes confirmed names from uncertain suggestions on PeopleCard and in MediaViewerModal and notifies onDataChanged', async () => {
    const dobbySuggested = makeIdentity({
      id: 'id-dobby-suggested',
      displayName: 'Dobby',
      confirmedCount: 0,
      needsReviewCount: 2,
      photoCount: 2
    })
    const mollyConfirmed = makeIdentity({
      id: 'id-molly-confirmed',
      displayName: 'Molly',
      confirmedCount: 5,
      needsReviewCount: 0,
      photoCount: 5
    })

    const { unmount } = render(
      <>
        <PeopleCard
          identity={dobbySuggested}
          mergeMode={false}
          isSelectedForMerge={false}
          onOpenOrToggleMerge={vi.fn()}
          onSubmitName={vi.fn(async () => true)}
        />
        <PeopleCard
          identity={mollyConfirmed}
          mergeMode={false}
          isSelectedForMerge={false}
          onOpenOrToggleMerge={vi.fn()}
          onSubmitName={vi.fn(async () => true)}
        />
      </>
    )

    expect(screen.getByTestId('people-card-id-dobby-suggested')).toHaveTextContent(
      'Might be Dobby?'
    )
    expect(screen.getByTestId('people-card-id-molly-confirmed')).toHaveTextContent('Molly')
    expect(screen.getByTestId('people-card-id-molly-confirmed')).not.toHaveTextContent(
      'Might be Molly?'
    )
    unmount()

    const photo: PhotoItem = {
      id: 77,
      sourceId: 1,
      originalPath: 'D:\\samples\\dobby_molly.jpg',
      fileName: 'dobby_molly.jpg',
      extension: '.jpg',
      category: 'photo',
      discoveryObservationId: 1,
      byteSize: 4096,
      filesystemBirthtimeMs: 1000,
      filesystemMtimeMs: 2000,
      inferredCaptureTimeMs: null,
      firstDiscoveredAtMs: 1000,
      lastSeenAtMs: 2000,
      activeHash: 'a'.repeat(64),
      activeHashVerifiedAtMs: 2000,
      rating: null,
      flag: 'none',
      annotationVersion: 0
    }

    const onPeopleUpdated = vi.fn()
    window.api = {
      getOriginalPhoto: vi.fn(async () => ({
        status: 'ready',
        locationId: 77,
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
            fileLocationId: 77,
            contentRevision: 'rev-1',
            subjectKind: 'pet',
            species: 'dog',
            source: 'detected',
            bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.99,
            qualityScore: 0.9,
            identityId: 'id-molly-confirmed',
            identityName: 'Molly',
            identityKind: 'pet',
            suggestedIdentityId: null,
            suggestedIdentityName: null,
            suggestionScore: 0.95,
            suggestionMargin: 0.4,
            suggestionReason: null,
            assignmentState: 'confirmed',
            clusterId: null,
            isActive: true,
            createdAtMs: 1000,
            updatedAtMs: 1000
          },
          {
            id: 'obs-2',
            fileLocationId: 77,
            contentRevision: 'rev-1',
            subjectKind: 'pet',
            species: 'dog',
            source: 'detected',
            bbox: { x: 0.5, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.9,
            qualityScore: 0.8,
            identityId: null,
            identityName: null,
            identityKind: null,
            suggestedIdentityId: 'id-dobby-suggested',
            suggestedIdentityName: 'Dobby',
            suggestionScore: 0.42,
            suggestionMargin: 0.05,
            suggestionReason: 'Possible match',
            assignmentState: 'needs_review',
            clusterId: null,
            isActive: true,
            createdAtMs: 1000,
            updatedAtMs: 1000
          }
        ]
      })),
      listIdentities: vi.fn(async () => ({
        items: [dobbySuggested, mollyConfirmed],
        totalCount: 2,
        counts: { everyone: 2, people: 0, pets: 2, unnamed: 0, needsReview: 1 }
      })),
      assignObservation: vi.fn(async () => ({
        success: true,
        summary: 'Confirmed Dobby'
      }))
    } as unknown as VaultApi

    render(
      <MediaViewerModal
        open
        items={[photo]}
        getItemAtIndex={() => photo}
        totalCount={1}
        currentIndex={0}
        onNavigate={vi.fn()}
        onClose={vi.fn()}
        onOpenDetails={vi.fn()}
        onPeopleUpdated={onPeopleUpdated}
      />
    )

    const strip = await screen.findByTestId('viewer-recognized-names-strip')
    expect(strip).toHaveTextContent('Molly')
    expect(strip).toHaveTextContent('Confirmed')
    expect(strip).toHaveTextContent('Might be Dobby?')
    expect(strip).toHaveTextContent('Suggestion')

    // Confirming Dobby propagates update immediately
    fireEvent.click(screen.getByTestId('viewer-recognized-edit-obs-2'))
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, confirm' }))
    await waitFor(() => expect(onPeopleUpdated).toHaveBeenCalledTimes(1))
  })
})
