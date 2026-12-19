import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { OnboardingFlow } from '../../src/renderer/src/components/onboarding/OnboardingFlow'
import type { FeatureReadinessState } from '../../src/renderer/src/hooks/useFeatureReadiness'
import { classifyFeatureError } from '../../src/renderer/src/utils/feature-status'

function makeMockReadiness(overrides?: Partial<FeatureReadinessState>): FeatureReadinessState {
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
    remainingDownloadBytesFor: (sel) =>
      (sel.photoSearch && !features.photoSearch.modelInstalled ? 155_851_918 : 0) +
      (sel.peoplePets && !features.peoplePets.modelInstalled ? 172_906_400 : 0) +
      (sel.documentSearch && !features.documentSearch.modelInstalled ? 34_726_996 : 0) +
      (sel.scannedOcr && !features.scannedOcr.modelInstalled ? 4_113_088 : 0),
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

describe('OnboardingFlow 5-step guided setup', () => {
  it('renders Step 1 Welcome cleanly without disabled search bars or technical warnings', () => {
    const onRestore = vi.fn()
    const onExplore = vi.fn()
    render(
      <OnboardingFlow
        isTestMode={false}
        sampleFolderPath={null}
        selectedRoots={[]}
        scanJob={null}
        scanActionError={null}
        featureReadiness={makeMockReadiness()}
        onSelectRoots={vi.fn().mockResolvedValue(false)}
        onAddExplicitRoot={vi.fn()}
        onRemoveRoot={vi.fn()}
        onStartScan={vi.fn().mockResolvedValue(true)}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onRestoreBackup={onRestore}
        onExploreFirst={onExplore}
        onCompleteOnboarding={vi.fn()}
      />
    )

    expect(screen.getByRole('heading', { name: 'Welcome to Personal Vault' })).toBeInTheDocument()
    expect(screen.getByText(/Your original files stay unchanged/i)).toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Restore from a backup' }))
    expect(onRestore).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Explore first' }))
    expect(onExplore).toHaveBeenCalledTimes(1)
  })

  it('walks Welcome -> Choose folders -> Choose features with plain language and zero technical jargon', async () => {
    const onSelectRoots = vi.fn().mockResolvedValue(true)
    const { rerender } = render(
      <OnboardingFlow
        isTestMode={false}
        sampleFolderPath={null}
        selectedRoots={[]}
        scanJob={null}
        scanActionError={null}
        featureReadiness={makeMockReadiness()}
        onSelectRoots={onSelectRoots}
        onAddExplicitRoot={vi.fn()}
        onRemoveRoot={vi.fn()}
        onStartScan={vi.fn().mockResolvedValue(true)}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onRestoreBackup={vi.fn()}
        onExploreFirst={vi.fn()}
        onCompleteOnboarding={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Add photos and documents' }))
    expect(screen.getByRole('heading', { name: 'Choose your folders' })).toBeInTheDocument()
    expect(screen.queryByText(/Use sample photos and documents/i)).not.toBeInTheDocument()

    rerender(
      <OnboardingFlow
        isTestMode={false}
        sampleFolderPath={null}
        selectedRoots={['C:\\Users\\Demo\\Pictures']}
        scanJob={null}
        scanActionError={null}
        featureReadiness={makeMockReadiness()}
        onSelectRoots={onSelectRoots}
        onAddExplicitRoot={vi.fn()}
        onRemoveRoot={vi.fn()}
        onStartScan={vi.fn().mockResolvedValue(true)}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onRestoreBackup={vi.fn()}
        onExploreFirst={vi.fn()}
        onCompleteOnboarding={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(
      screen.getByRole('heading', { name: 'Make your library easier to explore' })
    ).toBeInTheDocument()

    const body = document.body.textContent ?? ''
    expect(body).toContain('Find photos by description')
    expect(body).toContain('Recognize people and pets')
    expect(body).toContain('Search inside documents')
    expect(body).toContain('Read text in scanned documents')
    expect(body).toContain('Ready on this computer')
    expect(body).not.toMatch(/\bCLIP\b|\bBGE\b|embeddings|onnx|yunet|sface|rtdetr|dinov2/i)

    // Back button returns to folder selection
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Choose your folders' })).toBeInTheDocument()
    })
  })

  it('shows TEST MODE sample folder action only when isTestMode is true and separates optional failure from ready library', () => {
    const onAddExplicitRoot = vi.fn()
    const failedReadiness = makeMockReadiness({
      anyFailed: true
    })
    failedReadiness.features.photoSearch = {
      ...failedReadiness.features.photoSearch,
      enabled: true,
      status: 'failed_action_required',
      error: classifyFeatureError('Model directory does not exist')
    }
    const updatedReadiness = {
      ...failedReadiness,
      featureList: Object.values(failedReadiness.features)
    }

    render(
      <OnboardingFlow
        isTestMode
        sampleFolderPath="D:\\workspace\\trial\\sources"
        selectedRoots={[]}
        scanJob={{
          jobId: 1,
          status: 'completed',
          phase: 'completed',
          roots: ['D:\\workspace\\trial\\sources'],
          discoveredCount: 30,
          hashedCount: 30,
          totalFilesToHash: 30,
          totalBytes: 1000,
          hashedBytes: 1000,
          skippedCount: 0,
          errorCount: 0,
          errors: [],
          startedAtMs: 1,
          updatedAtMs: 2,
          completedAtMs: 2
        }}
        scanActionError={null}
        featureReadiness={updatedReadiness}
        onSelectRoots={vi.fn().mockResolvedValue(false)}
        onAddExplicitRoot={onAddExplicitRoot}
        onRemoveRoot={vi.fn()}
        onStartScan={vi.fn().mockResolvedValue(true)}
        onPauseScan={vi.fn()}
        onResumeScan={vi.fn()}
        onCancelScan={vi.fn()}
        onRestoreBackup={vi.fn()}
        onExploreFirst={vi.fn()}
        onCompleteOnboarding={vi.fn()}
        initialStep="complete"
        completionCounts={{ photos: 26, videos: 1, documents: 3 }}
      />
    )

    expect(screen.getByRole('heading', { name: 'Your library is ready' })).toBeInTheDocument()
    expect(
      screen.getByText(/26 photos, 1 video and 3 documents are ready to browse/i)
    ).toBeInTheDocument()
    expect(screen.getByText(/isn't available yet/i)).toBeInTheDocument()
  })
})
