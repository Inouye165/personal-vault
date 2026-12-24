// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type { VaultApi } from '../../src/preload/index.d'

function makeMockApi(overrides: Record<string, unknown> = {}): VaultApi {
  return {
    getAppInfo: vi.fn(async () => ({
      name: 'Personal Vault',
      version: '0.1.0',
      platform: 'win32',
      isPackaged: false
    })),
    getVaultStatus: vi.fn(async () => ({ sourceCount: 1, itemCount: 2, isReady: true })),
    setTab: vi.fn(async () => true),
    selectRoots: vi.fn(async () => ({ cancelled: true, rootPaths: [] })),
    startScan: vi.fn(async () => ({ success: true })),
    pauseScan: vi.fn(async () => ({ success: true })),
    resumeScan: vi.fn(async () => ({ success: true })),
    cancelScan: vi.fn(async () => ({ success: true })),
    dismissScanJob: vi.fn(async () => ({ success: true })),
    getActiveScanJob: vi.fn(async () => ({ job: null })),
    getLatestScanJob: vi.fn(async () => ({ job: null })),
    onScanProgress: vi.fn(() => () => {}),
    onMediaLibraryUpdated: vi.fn(() => () => {}),
    onUpdateState: vi.fn(() => () => {}),
    getUpdateState: vi.fn(async () => ({ configured: false, phase: 'idle' })),
    getPhotosPage: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 20,
      hasMore: false
    })),
    getThumbnail: vi.fn(async () => ({ status: 'missing', locationId: 1, reason: 'mock' })),
    cancelThumbnail: vi.fn(async () => ({ success: true, locationId: 1 })),
    getDocumentsPage: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 20,
      hasMore: false
    })),
    getDocumentExtensionFacets: vi.fn(async () => ({ items: [] })),
    getDocumentClassificationProgress: vi.fn(async () => null),
    getDocumentClassificationFacets: vi.fn(async () => ({
      purposeCounts: {
        legal: 0,
        lists: 0,
        instructions: 0,
        receipts: 0,
        recipes: 0,
        other: 0,
        unknown: 0
      },
      originCounts: { personal: 0, software_project: 0, application_system: 0, unknown: 0 },
      clutterCount: 0,
      totalDocuments: 0,
      overriddenCount: 0
    })),
    getPhotoMetadataFacets: vi.fn(async () => ({ items: [] })),
    getPhotoMetadataProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle',
      totalPhotos: 0,
      processedPhotos: 0,
      extractedPhotos: 0,
      absentMetadataPhotos: 0,
      reusedPhotos: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      unavailablePhotos: 0,
      pendingPhotos: 0,
      lastError: null,
      coverage: {
        parserRecipeVersion: 'exif_tech_v2',
        totalPhotos: 0,
        extractedCount: 0,
        noMetadataCount: 0,
        unsupportedCount: 0,
        failedCount: 0,
        unavailableCount: 0,
        staleCount: 0,
        unprocessedCount: 0
      }
    })),
    onPhotoMetadataProgress: vi.fn(() => () => {}),
    getSemanticModelStatus: vi.fn(async () => ({
      state: 'missing',
      modelId: 'clip',
      modelCommit: '1',
      modelManifestSha256: '0'.repeat(64),
      preprocessingVersion: 'v1',
      dimensions: 512,
      requiredBytes: 156_000_000,
      downloadedBytes: 0,
      currentArtifact: null,
      verifiedAtMs: null,
      error: null,
      lastReplacementError: null
    })),
    onSemanticModelStatus: vi.fn(() => () => {}),
    getSemanticIndexProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle',
      totalPhotos: 0,
      processedPhotos: 0,
      reusedPhotos: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      pendingPhotos: 0,
      totalCatalogPhotos: 0,
      currentIndexedPhotos: 0,
      lastError: null
    })),
    onSemanticIndexProgress: vi.fn(() => () => {}),
    listCollections: vi.fn(async () => ({ items: [], totalCount: 0, offset: 0, limit: 50 })),
    getSimilarityProgress: vi.fn(async () => ({ status: 'idle', candidatePairsFound: 0 })),
    getDuplicateGroups: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      totalLibraryCount: 0,
      unhashedFileCount: 0,
      connectedRoots: [],
      offset: 0,
      limit: 20,
      hasMore: false
    })),
    listBackupDestinations: vi.fn(async () => []),
    listBackupJobs: vi.fn(async () => ({ items: [], total: 0, limit: 20, offset: 0 })),
    getActiveBackupJob: vi.fn(async () => null),
    onBackupProgress: vi.fn(() => () => {}),
    getBackupSummary: vi.fn(async () => ({
      hasActiveVault: false,
      activeVaultName: null,
      activeVaultPath: null,
      vaultFileCount: 0,
      vaultLogicalBytes: 0,
      catalogedFileCount: 2,
      excludedScannedOnlyCount: 2,
      catalogApproxBytes: 4096,
      annotationsApproxBytes: 0,
      estimatedTotalBytes: 4096,
      isCatalogOnly: true
    })),
    listIdentities: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
    })),
    getPeopleModelStatus: vi.fn(async () => ({
      state: 'unprovisioned',
      humanReady: false,
      petReady: false,
      totalBytes: 0,
      downloadedBytes: 0,
      installDir: null,
      executionProvider: 'auto',
      activeProviderDescription: null,
      error: null,
      details: { humanModelLabel: '', petModelLabel: '', experimentalPetNote: '' }
    })),
    getPeopleIndexProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle',
      scopeMode: null,
      totalPhotos: 0,
      processedPhotos: 0,
      reusedPhotos: 0,
      analyzedPhotos: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      detectedFaces: 0,
      detectedPets: 0,
      coverageAnalyzed: 0,
      coverageTotalEligible: 0,
      executionProviderUsed: null,
      errorMessage: null,
      updatedAtMs: 0
    })),
    onPeopleModelStatus: vi.fn(() => () => {}),
    onPeopleIndexProgress: vi.fn(() => () => {}),
    ...overrides
  } as unknown as VaultApi
}

describe('Navigation model, Settings, and Startup preferences', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.api = makeMockApi()
  })

  afterEach(() => {
    cleanup()
    Reflect.deleteProperty(window, 'api')
    vi.restoreAllMocks()
  })

  it('renders the 6 primary sidebar destinations plus Settings at the bottom, and starts on People & Pets by default', async () => {
    await act(async () => {
      render(<App />)
    })

    const primaryNav = screen.getByRole('navigation', { name: /views/i })
    const primaryLabels = Array.from(primaryNav.querySelectorAll('.nav-item')).map((el) =>
      el.textContent?.trim()
    )
    expect(primaryLabels).toEqual([
      'Home',
      'Photos',
      'People & Pets',
      'Documents',
      'Favorites',
      'Albums'
    ])

    const bottomNav = screen.getByTestId('sidebar-bottom-nav')
    const bottomLabels = Array.from(bottomNav.querySelectorAll('.nav-item')).map((el) =>
      el.textContent?.trim()
    )
    expect(bottomLabels).toEqual(['Settings'])

    expect(within(primaryNav).getByRole('button', { name: 'People & Pets' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.queryByRole('button', { name: 'All Items' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Backup & Restore' })).not.toBeInTheDocument()
  })

  it('persists "When Personal Vault opens" preference and supports explicit startup page & last visited page', async () => {
    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    })

    const startupSelect = screen.getByTestId('settings-startup-page-select') as HTMLSelectElement
    expect(startupSelect.value).toBe('people')

    // Choose Favorites as startup page
    await act(async () => {
      fireEvent.change(startupSelect, { target: { value: 'favorites' } })
    })
    cleanup()

    await act(async () => {
      render(<App />)
    })
    expect(screen.getByRole('button', { name: 'Favorites' })).toHaveAttribute(
      'aria-current',
      'page'
    )

    // Switch preference to "Last page I visited", visit Documents, then remount
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    })
    await act(async () => {
      fireEvent.change(screen.getByTestId('settings-startup-page-select'), {
        target: { value: 'last_visited' }
      })
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Documents' }))
    })
    cleanup()

    await act(async () => {
      render(<App />)
    })
    expect(screen.getByRole('button', { name: 'Documents' })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it('safely falls back to People & Pets when stored startup or last-visited preferences are invalid or removed', async () => {
    window.localStorage.setItem('pv.preferences.startupPage', 'all')
    window.localStorage.setItem('pv.preferences.lastVisitedTab', 'bogus_removed_tab')

    await act(async () => {
      render(<App />)
    })

    expect(screen.getByRole('button', { name: 'People & Pets' })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it('opens Backup & Restore prominently from Settings and returns cleanly to Settings', async () => {
    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-cat-backup'))
    })

    const openBackupBtn = screen.getByTestId('settings-open-backup-btn')
    await act(async () => {
      fireEvent.click(openBackupBtn)
    })

    expect(screen.getByTestId('backup-restore-panel')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-current', 'page')

    const backBtn = screen.getByTestId('subview-back-btn')
    expect(backBtn).toHaveTextContent(/back to settings/i)
    await act(async () => {
      fireEvent.click(backBtn)
    })
    expect(screen.getByTestId('settings-panel')).toBeInTheDocument()
  })

  it('opens All Files from Settings ("Browse all files") and returns cleanly', async () => {
    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-browse-all-btn'))
    })

    expect(await screen.findByTestId('all-items-library-view')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId('subview-back-btn'))
    })
    expect(screen.getByTestId('settings-panel')).toBeInTheDocument()
  })
})
