import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SettingsPanel } from '../../src/renderer/src/components/SettingsPanel'
import type { FeatureReadinessState } from '../../src/renderer/src/hooks/useFeatureReadiness'

function mockReadiness(): FeatureReadinessState {
  const features = {
    photoSearch: {
      id: 'photoSearch' as const,
      label: 'Find photos by description',
      shortLabel: 'Photo search',
      status: 'available' as const,
      enabled: true,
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
      onboardingStatus: 'completed',
      photoSearchEnabled: true,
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
    retryAllFailed: vi.fn().mockResolvedValue(undefined)
  }
}

describe('SettingsPanel 6-category organization', () => {
  it('renders all 6 clear categories and keeps Advanced and TEST tools cleanly scoped', () => {
    render(
      <SettingsPanel
        sourceCount={1}
        isTestMode={false}
        preferences={{
          startupPage: 'home',
          showMemoriesOnHome: true,
          showRecentDocumentsOnHome: true,
          showDocumentPreviewsOnHome: true,
          dismissedSuggestions: [],
          setStartupPage: vi.fn(),
          setShowMemoriesOnHome: vi.fn(),
          setShowRecentDocumentsOnHome: vi.fn(),
          setShowDocumentPreviewsOnHome: vi.fn(),
          dismissSuggestion: vi.fn(),
          restoreDismissedSuggestions: vi.fn(),
          recordVisitedTab: vi.fn()
        }}
        featureReadiness={mockReadiness()}
        theme="light"
        onSelectTheme={vi.fn()}
        onOpenBackupRestore={vi.fn()}
        onBrowseAllFiles={vi.fn()}
        onOpenReviewDuplicates={vi.fn()}
        onOpenReviewBursts={vi.fn()}
        onAddFolder={vi.fn()}
      />
    )

    expect(screen.getByRole('button', { name: 'General' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Photos and documents' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Search and recognition' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Backup and restore' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Privacy' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Advanced' })).toBeInTheDocument()

    // Production must not expose test-only folder controls
    fireEvent.click(screen.getByRole('button', { name: 'Photos and documents' }))
    expect(
      screen.queryByRole('button', { name: /Open test photos folder/i })
    ).not.toBeInTheDocument()

    // Switch to Search and recognition
    fireEvent.click(screen.getByRole('button', { name: 'Search and recognition' }))
    expect(screen.getByText('Find photos by description')).toBeInTheDocument()
    expect(screen.getByText('Recognize people and pets')).toBeInTheDocument()
    expect(screen.getByText('Search inside documents')).toBeInTheDocument()
    expect(screen.getByText('Read text in scanned documents')).toBeInTheDocument()

    // Backup & Restore accessible directly with a single clear button
    fireEvent.click(screen.getByRole('button', { name: 'Backup and restore' }))
    expect(screen.getByTestId('settings-open-backup-btn')).toHaveTextContent('Set up a backup')
  })
})
