// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OnboardingFlow } from '../../src/renderer/src/components/onboarding/OnboardingFlow'
import { PreparingLibraryStep } from '../../src/renderer/src/components/onboarding/PreparingLibraryStep'
import { SetupCompleteStep } from '../../src/renderer/src/components/onboarding/SetupCompleteStep'
import { ChooseFoldersStep } from '../../src/renderer/src/components/onboarding/ChooseFoldersStep'
import type { ScanJobProgress } from '../../src/shared/validation/ipc-schemas'
import type { FeatureReadinessState } from '../../src/renderer/src/hooks/useFeatureReadiness'
import { classifyFeatureError } from '../../src/renderer/src/utils/feature-status'

function makeReadiness(overrides?: Partial<FeatureReadinessState>): FeatureReadinessState {
  const features = {
    photoSearch: {
      id: 'photoSearch' as const,
      label: 'Find photos by description',
      shortLabel: 'Photo search',
      status: 'ready_to_enable' as const,
      enabled: false,
      modelInstalled: true,
      requiredBytes: 0,
      downloadedBytes: 155_851_918,
      progressLabel: null,
      progressValue: null,
      progressMax: null,
      skippedCount: 0,
      error: null
    },
    peoplePets: {
      id: 'peoplePets' as const,
      label: 'Recognize people and pets',
      shortLabel: 'People & Pets',
      status: 'not_enabled' as const,
      enabled: false,
      modelInstalled: false,
      requiredBytes: 172_906_400,
      downloadedBytes: 0,
      progressLabel: null,
      progressValue: null,
      progressMax: null,
      skippedCount: 0,
      error: null
    },
    documentSearch: {
      id: 'documentSearch' as const,
      label: 'Search inside documents',
      shortLabel: 'Document search',
      status: 'not_enabled' as const,
      enabled: false,
      modelInstalled: false,
      requiredBytes: 34_726_996,
      downloadedBytes: 0,
      progressLabel: null,
      progressValue: null,
      progressMax: null,
      skippedCount: 0,
      error: null
    },
    scannedOcr: {
      id: 'scannedOcr' as const,
      label: 'Read text in scanned documents',
      shortLabel: 'Scanned documents',
      status: 'not_enabled' as const,
      enabled: false,
      modelInstalled: false,
      requiredBytes: 4_113_088,
      downloadedBytes: 0,
      progressLabel: null,
      progressValue: null,
      progressMax: null,
      skippedCount: 0,
      error: null
    }
  }
  return {
    preferences: {
      onboardingStatus: 'pending',
      photoSearchEnabled: false,
      peoplePetsEnabled: false,
      documentSearchEnabled: false,
      scannedOcrEnabled: false
    },
    features,
    featureList: Object.values(features),
    anyActive: false,
    anyFailed: false,
    remainingDownloadBytesFor: () => 0,
    setOnboardingStatus: vi.fn(),
    updateFeaturePreferences: vi.fn(),
    refreshStatuses: vi.fn().mockResolvedValue(undefined),
    startAuthorizedFeatures: vi.fn().mockResolvedValue(undefined),
    enableFeature: vi.fn().mockResolvedValue(undefined),
    disableFeature: vi.fn(),
    retryFeature: vi.fn().mockResolvedValue(undefined),
    retryAllFailed: vi.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

function makeScanJob(overrides: Partial<ScanJobProgress> = {}): ScanJobProgress {
  return {
    jobId: 1,
    status: 'running',
    phase: 'discovery',
    roots: ['D:\\sample\\photos'],
    discoveredCount: 0,
    hashedCount: 0,
    totalFilesToHash: 0,
    totalBytes: 0,
    hashedBytes: 0,
    skippedCount: 0,
    errorCount: 0,
    errors: [],
    startedAtMs: 1,
    updatedAtMs: 2,
    completedAtMs: null,
    ...overrides
  }
}

describe('Onboarding recovery and empty states (B2)', () => {
  const originalApi = window.api

  afterEach(() => {
    cleanup()
    window.api = originalApi
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('never traps the user with 0 enabled buttons or wrong reassurance when cancelled with 0 files', () => {
    const onRetryScan = vi.fn()
    const onChooseAnotherFolder = vi.fn()
    const onStartBrowsing = vi.fn()

    render(
      <PreparingLibraryStep
        scanJob={makeScanJob({ status: 'cancelled', phase: 'discovery', discoveredCount: 0 })}
        scanActionError={null}
        counts={{ photos: 0, videos: 0, documents: 0 }}
        featureReadiness={makeReadiness()}
        requestedFeatures={{
          photoSearch: false,
          peoplePets: false,
          documentSearch: false,
          scannedOcr: false
        }}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onStartBrowsing={onStartBrowsing}
        onRetryScan={onRetryScan}
        onChooseAnotherFolder={onChooseAnotherFolder}
      />
    )

    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/Looking through your selected folders/i)
    expect(text).not.toMatch(/finish preparing everything in the background/i)
    expect(text).toMatch(/original files/i)

    const enabledButtons = screen
      .getAllByRole('button')
      .filter((btn) => !(btn as HTMLButtonElement).disabled)
    expect(enabledButtons.length).toBeGreaterThanOrEqual(3)

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))
    expect(onRetryScan).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Choose another folder/i }))
    expect(onChooseAnotherFolder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Explore Personal Vault/i }))
    expect(onStartBrowsing).toHaveBeenCalledTimes(1)
  })

  it('shows plain-language recovery without raw POSIX codes when scan fails before discovery', () => {
    const onRetryScan = vi.fn()
    const onChooseAnotherFolder = vi.fn()
    const onStartBrowsing = vi.fn()

    render(
      <PreparingLibraryStep
        scanJob={makeScanJob({
          status: 'failed',
          phase: 'discovery',
          discoveredCount: 0,
          errorCount: 1,
          errorMessage: 'Folder access failed (EACCES)'
        })}
        scanActionError={null}
        counts={{ photos: 0, videos: 0, documents: 0 }}
        featureReadiness={makeReadiness()}
        requestedFeatures={{
          photoSearch: false,
          peoplePets: false,
          documentSearch: false,
          scannedOcr: false
        }}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onStartBrowsing={onStartBrowsing}
        onRetryScan={onRetryScan}
        onChooseAnotherFolder={onChooseAnotherFolder}
      />
    )

    expect(screen.getByRole('button', { name: /Try again/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Choose another folder/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Explore Personal Vault/i })).toBeEnabled()
    expect(document.body.textContent ?? '').not.toMatch(/Looking through your selected folders/i)
    const lead = document.querySelector('.onboarding-lead')
    expect(lead?.textContent ?? '').toMatch(/permission to read that folder/i)
    expect(lead?.textContent ?? '').not.toMatch(/\(EACCES\)/)
    const details = document.querySelector('details')
    expect(details).not.toBeNull()
    expect(details?.open).toBe(false)
  })

  it('shows honest count and enabled Start browsing, Try again, and Choose another folder after partial cancellation', () => {
    const onRetryScan = vi.fn()
    const onChooseAnotherFolder = vi.fn()
    const onStartBrowsing = vi.fn()

    render(
      <PreparingLibraryStep
        scanJob={makeScanJob({ status: 'cancelled', phase: 'discovery', discoveredCount: 12 })}
        scanActionError={null}
        counts={{ photos: 9, videos: 1, documents: 2 }}
        featureReadiness={makeReadiness()}
        requestedFeatures={{
          photoSearch: false,
          peoplePets: false,
          documentSearch: false,
          scannedOcr: false
        }}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onStartBrowsing={onStartBrowsing}
        onRetryScan={onRetryScan}
        onChooseAnotherFolder={onChooseAnotherFolder}
      />
    )

    expect(document.body.textContent ?? '').not.toMatch(
      /finish preparing everything in the background/i
    )
    expect(screen.getByText(/9 photos found/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Start browsing/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Try again/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Choose another folder/i })).toBeEnabled()
  })

  it('shows Resume, Choose another folder, and Start browsing when scan was interrupted after restart', () => {
    const onResumeScan = vi.fn()
    const onChooseAnotherFolder = vi.fn()
    const onStartBrowsing = vi.fn()

    render(
      <PreparingLibraryStep
        scanJob={makeScanJob({ status: 'interrupted', phase: 'hashing', discoveredCount: 4 })}
        scanActionError={null}
        counts={{ photos: 4, videos: 0, documents: 0 }}
        featureReadiness={makeReadiness()}
        requestedFeatures={{
          photoSearch: false,
          peoplePets: false,
          documentSearch: false,
          scannedOcr: false
        }}
        onPauseScan={vi.fn()}
        onResumeScan={onResumeScan}
        onCancelScan={vi.fn()}
        onStartBrowsing={onStartBrowsing}
        onChooseAnotherFolder={onChooseAnotherFolder}
      />
    )

    expect(screen.getByRole('button', { name: /Resume/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Choose another folder/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Start browsing/i })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: /Resume/i }))
    expect(onResumeScan).toHaveBeenCalledTimes(1)
  })

  it('shows Resume, Cancel, and Start browsing when paused with files found', () => {
    const onResumeScan = vi.fn()
    const onCancelScan = vi.fn()
    const onStartBrowsing = vi.fn()

    render(
      <PreparingLibraryStep
        scanJob={makeScanJob({ status: 'paused', phase: 'hashing', discoveredCount: 6 })}
        scanActionError={null}
        counts={{ photos: 6, videos: 0, documents: 0 }}
        featureReadiness={makeReadiness()}
        requestedFeatures={{
          photoSearch: false,
          peoplePets: false,
          documentSearch: false,
          scannedOcr: false
        }}
        onPauseScan={vi.fn()}
        onResumeScan={onResumeScan}
        onCancelScan={onCancelScan}
        onStartBrowsing={onStartBrowsing}
      />
    )

    expect(screen.getByRole('button', { name: /Resume/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Start browsing/i })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }))
    expect(onCancelScan).toHaveBeenCalledTimes(1)
  })

  it('never displays "Your library is ready" for an empty or unsupported-only folder', () => {
    const onChooseAnotherFolder = vi.fn()
    const onExplore = vi.fn()

    render(
      <SetupCompleteStep
        counts={{ photos: 0, videos: 0, documents: 0 }}
        featureReadiness={makeReadiness()}
        scanJob={makeScanJob({
          status: 'completed',
          phase: 'completed',
          discoveredCount: 0,
          skippedCount: 5,
          skippedReasons: { unsupported_extension: 3, hidden_or_system_entry: 2 }
        })}
        onExplore={onExplore}
        onRetryFailed={vi.fn()}
        onChooseAnotherFolder={onChooseAnotherFolder}
      />
    )

    expect(screen.queryByRole('heading', { name: 'Your library is ready' })).toBeNull()
    expect(
      screen.getByText(/No supported photos, videos, or documents were found in that folder\./i)
    ).toBeInTheDocument()
    expect(screen.getByText(/Review skipped files/i)).toBeInTheDocument()
    expect(screen.getByText(/Unsupported file types: 3/i)).toBeInTheDocument()
    expect(screen.getByText(/Hidden or system files: 2/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Choose another folder/i }))
    expect(onChooseAnotherFolder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Explore Personal Vault/i }))
    expect(onExplore).toHaveBeenCalledTimes(1)
  })

  it('shows skipped files disclosure and calm optional AI failure reassurance on successful scan', () => {
    const onRetryFailed = vi.fn()
    const readiness = makeReadiness({ anyFailed: true })
    readiness.features.photoSearch = {
      ...readiness.features.photoSearch,
      enabled: true,
      status: 'failed_action_required',
      error: classifyFeatureError('fetch failed')
    }
    const failedReadiness = {
      ...readiness,
      featureList: Object.values(readiness.features)
    }

    render(
      <SetupCompleteStep
        counts={{ photos: 10, videos: 2, documents: 1 }}
        featureReadiness={failedReadiness}
        scanJob={makeScanJob({
          status: 'completed',
          phase: 'completed',
          discoveredCount: 13,
          skippedCount: 4,
          skippedReasons: { software_clutter_file: 4 }
        })}
        onExplore={vi.fn()}
        onRetryFailed={onRetryFailed}
      />
    )

    expect(screen.getByRole('heading', { name: 'Your library is ready' })).toBeInTheDocument()
    expect(screen.getByText(/Review skipped files/i)).toBeInTheDocument()
    expect(screen.getByText(/Software or build files: 4/i)).toBeInTheDocument()
    expect(screen.getByText(/Your original files stay unchanged/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))
    expect(onRetryFailed).toHaveBeenCalledTimes(1)
  })

  it('uses consolidated non-overlapping getOnboardingSummary polling when available', async () => {
    vi.useFakeTimers()
    let resolveSummary!: (val: { photos: number; videos: number; documents: number }) => void
    const getOnboardingSummary = vi.fn(
      () =>
        new Promise<{ photos: number; videos: number; documents: number }>((resolve) => {
          resolveSummary = resolve
        })
    )
    const getPhotosPage = vi.fn()
    const getDocumentsPage = vi.fn()

    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getOnboardingSummary,
      getPhotosPage,
      getDocumentsPage
    }

    render(
      <OnboardingFlow
        isTestMode={false}
        sampleFolderPath={null}
        selectedRoots={['D:\\sample']}
        scanJob={makeScanJob({ status: 'running', phase: 'hashing', discoveredCount: 5 })}
        scanActionError={null}
        featureReadiness={makeReadiness()}
        onSelectRoots={vi.fn().mockResolvedValue(false)}
        onAddExplicitRoot={vi.fn()}
        onRemoveRoot={vi.fn()}
        onStartScan={vi.fn().mockResolvedValue(true)}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onRestoreBackup={vi.fn()}
        onExploreFirst={vi.fn()}
        onCompleteOnboarding={vi.fn()}
        initialStep="preparing"
      />
    )

    expect(getOnboardingSummary).toHaveBeenCalledTimes(1)
    expect(getPhotosPage).not.toHaveBeenCalled()
    expect(getDocumentsPage).not.toHaveBeenCalled()

    // While first poll is still in flight, interval ticks must NOT stack overlapping calls
    await act(async () => {
      vi.advanceTimersByTime(3000)
    })
    expect(getOnboardingSummary).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSummary({ photos: 3, videos: 1, documents: 1 })
      await Promise.resolve()
    })

    expect(screen.getByText(/3 photos found/i)).toBeInTheDocument()

    // Once resolved, the next interval tick starts a fresh poll cleanly.
    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    expect(getOnboardingSummary).toHaveBeenCalledTimes(2)
  })

  it('guards the 3-call fallback against overlapping polls when getOnboardingSummary is absent', async () => {
    vi.useFakeTimers()
    let resolvePhotos!: (val: { totalCount: number }) => void
    const getPhotosPage = vi.fn(
      () =>
        new Promise<{ totalCount: number }>((resolve) => {
          resolvePhotos = resolve
        })
    )
    const getDocumentsPage = vi.fn().mockResolvedValue({ totalCount: 1 })

    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getPhotosPage,
      getDocumentsPage
    }

    render(
      <OnboardingFlow
        isTestMode={false}
        sampleFolderPath={null}
        selectedRoots={['D:\\sample']}
        scanJob={makeScanJob({ status: 'running', phase: 'hashing', discoveredCount: 2 })}
        scanActionError={null}
        featureReadiness={makeReadiness()}
        onSelectRoots={vi.fn().mockResolvedValue(false)}
        onAddExplicitRoot={vi.fn()}
        onRemoveRoot={vi.fn()}
        onStartScan={vi.fn().mockResolvedValue(true)}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onRestoreBackup={vi.fn()}
        onExploreFirst={vi.fn()}
        onCompleteOnboarding={vi.fn()}
        initialStep="preparing"
      />
    )

    expect(getPhotosPage).toHaveBeenCalledTimes(2)
    expect(getDocumentsPage).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(3000)
    })
    // Still in flight — must not trigger another batch
    expect(getPhotosPage).toHaveBeenCalledTimes(2)
    expect(getDocumentsPage).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolvePhotos({ totalCount: 2 })
      await Promise.resolve()
    })
  })

  it('offers Choose another folder right inside the folder error callout when a folder is invalid or inaccessible', () => {
    const onSelectRoots = vi.fn().mockResolvedValue(true)

    render(
      <ChooseFoldersStep
        isTestMode={false}
        sampleFolderPath={null}
        selectedRoots={[]}
        actionError="That folder could not be accessed."
        onSelectRoots={onSelectRoots}
        onAddExplicitRoot={vi.fn()}
        onRemoveRoot={vi.fn()}
        onBack={vi.fn()}
        onContinue={vi.fn()}
      />
    )

    expect(screen.getByTestId('onboarding-folder-error')).toHaveTextContent(
      /could not be accessed/i
    )
    fireEvent.click(screen.getByRole('button', { name: /Choose another folder/i }))
    expect(onSelectRoots).toHaveBeenCalledTimes(1)
  })
})
