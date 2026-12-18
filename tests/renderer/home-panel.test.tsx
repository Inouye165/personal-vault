// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  HomeOverviewResponse,
  HomeSecondaryResponse
} from '../../src/shared/validation/home-ipc-schemas'
import type { VaultStatus } from '../../src/shared/validation/ipc-schemas'
import { HomePanel } from '../../src/renderer/src/components/home/HomePanel'

function makeVaultStatus(overrides: Partial<VaultStatus> = {}): VaultStatus {
  return {
    phase: 'idle',
    sourceCount: 1,
    itemCount: 5,
    totalBytes: 102400,
    hashedCount: 5,
    unhashedCount: 0,
    vaultConfigured: true,
    vaultPath: 'D:\\test-vault',
    isReadOnly: false,
    ...overrides
  } as unknown as VaultStatus
}

function makeOverview(overrides: Partial<HomeOverviewResponse> = {}): HomeOverviewResponse {
  return {
    libraryState: 'populated',
    sourceCount: 1,
    itemCount: 5,
    unavailableSources: [],
    isRecoveredCatalog: false,
    peopleRow: {
      namedIdentities: [
        {
          id: 'id-dobby-dog',
          kind: 'pet',
          species: 'dog',
          displayName: 'Dobby',
          isNamed: true,
          birthday: { precision: 'unknown', isoDate: null, year: null, windowDays: null },
          deathDateIso: null,
          preferredObservationId: 'obs-1',
          preferredFileLocationId: 101,
          preferredBbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          recognitionEnabled: true,
          isHidden: false,
          isIgnoredUnknown: false,
          isPinned: true,
          lastViewedAtMs: null,
          photoCount: 12,
          confirmedCount: 12,
          needsReviewCount: 0,
          earliestCaptureDate: '2024-05-01',
          latestCaptureDate: '2026-12-01',
          createdAtMs: 1000,
          updatedAtMs: 2000
        }
      ],
      totalNamedCount: 1,
      unnamedGroupCount: 0,
      needsReviewCount: 0,
      recognitionEnabled: true,
      recognitionModelReady: true
    },
    recentMedia: {
      datedItems: [
        {
          id: 101,
          sourceId: 1,
          originalPath: 'D:\\photos\\family.jpg',
          fileName: 'family.jpg',
          extension: '.jpg',
          category: 'photo',
          mediaKind: 'photo',
          discoveryObservationId: 1,
          byteSize: 2048,
          filesystemBirthtimeMs: 1700000000000,
          filesystemMtimeMs: 1700000000000,
          inferredCaptureTimeMs: 1700000000000,
          firstDiscoveredAtMs: 1700000000000,
          lastSeenAtMs: 1700000000000,
          activeHash: 'a'.repeat(64),
          activeHashVerifiedAtMs: 1700000000000,
          rating: null,
          flag: 'none',
          isFavorite: false,
          annotationVersion: 0
        },
        {
          id: 102,
          sourceId: 1,
          originalPath: 'D:\\photos\\clip.mp4',
          fileName: 'clip.mp4',
          extension: '.mp4',
          category: 'photo',
          mediaKind: 'video',
          videoContainer: 'mp4',
          videoDurationMs: 12000,
          discoveryObservationId: 2,
          byteSize: 8096,
          filesystemBirthtimeMs: 1700000000000,
          filesystemMtimeMs: 1700000000000,
          inferredCaptureTimeMs: 1700000000000,
          firstDiscoveredAtMs: 1700000000000,
          lastSeenAtMs: 1700000000000,
          activeHash: 'b'.repeat(64),
          activeHashVerifiedAtMs: 1700000000000,
          rating: null,
          flag: 'none',
          isFavorite: true,
          annotationVersion: 0
        }
      ],
      recentlyAddedItems: [],
      totalMediaCount: 2,
      unknownCaptureDateCount: 0
    },
    backupStatus: {
      state: 'protected',
      headline: 'Backup completed today',
      detail: 'All 5 cataloged items match verified vault copies in your backup.',
      actionLabel: 'Backup & Restore',
      catalogedItemCount: 5,
      verifiedVaultCopyCount: 5,
      backedUpVaultCopyCount: 5,
      unprotectedItemCount: 0,
      lastVerifiedAtMs: 1766000000000,
      hasConfiguredDestination: true,
      activeJobProgressText: null
    },
    suggestions: [],
    ...overrides
  }
}

function makeSecondary(overrides: Partial<HomeSecondaryResponse> = {}): HomeSecondaryResponse {
  return {
    memories: [
      {
        key: 'one_year_ago:2025-12-18',
        kind: 'one_year_ago',
        title: 'One year ago',
        subtitle: 'December 18, 2025',
        photoCount: 1,
        previewPhotoIds: [101],
        filterSpec: { kind: 'exact_year_day', year: 2025, month: 12, day: 18 }
      }
    ],
    recentDocuments: [
      {
        fileLocationId: 201,
        sourceId: 1,
        fileName: 'receipt.pdf',
        extension: '.pdf',
        originalPath: 'D:\\docs\\receipt.pdf',
        byteSize: 4096,
        filesystemBirthtimeMs: 1765000000000,
        filesystemMtimeMs: 1765000000000,
        firstDiscoveredAtMs: 1765000000000,
        lastSeenAtMs: 1765000000000,
        discoveryObservationId: 3,
        activeHash: 'c'.repeat(64),
        activeHashVerifiedAtMs: 1765000000000,
        extractionStatus: 'extracted',
        previewStatus: 'ready',
        pageCount: 2
      }
    ],
    totalDocumentCount: 1,
    ...overrides
  }
}

describe('HomePanel and People Lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      homeGetOverview: vi.fn().mockResolvedValue(makeOverview()),
      homeGetSecondary: vi.fn().mockResolvedValue(makeSecondary()),
      homeGetMemoryPhotos: vi.fn().mockResolvedValue({
        items: makeOverview().recentMedia.datedItems.slice(0, 1),
        totalCount: 1,
        offset: 0,
        limit: 50,
        hasMore: false
      }),
      homeDismissMemory: vi.fn().mockResolvedValue({ success: true }),
      homeRestoreMemories: vi.fn().mockResolvedValue({ success: true }),
      lookupNamedIdentities: vi.fn().mockResolvedValue({ items: [] }),
      getIdentityPortrait: vi.fn().mockResolvedValue({ status: 'unavailable', dataUrl: null }),
      getThumbnail: vi.fn().mockResolvedValue({ status: 'pending', locationId: 101 }),
      openDocument: vi.fn().mockResolvedValue({ opened: true }),
      setPhotoFavorite: vi.fn().mockResolvedValue({
        success: true,
        fileLocationId: 101,
        isFavorite: true,
        favoritedAtMs: 123
      })
    }
  })

  afterEach(() => {
    cleanup()
  })

  function renderHome(overrides: Partial<React.ComponentProps<typeof HomePanel>> = {}) {
    const props: React.ComponentProps<typeof HomePanel> = {
      vaultStatus: makeVaultStatus(),
      scanJobs: {
        job: null,
        selectedRoots: [],
        searchOptions: {
          mode: 'fast',
          excludeSystemFolders: true,
          excludeAppFolders: true
        },
        onSearchOptionsChange: vi.fn(),
        actionError: null,
        onSelectRoots: vi.fn().mockResolvedValue(false),
        onStartScan: vi.fn(),
        onPauseScan: vi.fn(),
        onResumeScan: vi.fn(),
        onCancelScan: vi.fn(),
        onDismissJob: vi.fn(),
        onClearRoots: vi.fn(),
        onClearJob: vi.fn()
      } as unknown as React.ComponentProps<typeof HomePanel>['scanJobs'],
      searchPrep: {
        photos: { kind: 'ready' },
        documents: { kind: 'ready' },
        anyActive: false,
        allReady: true,
        dismissed: true
      } as unknown as React.ComponentProps<typeof HomePanel>['searchPrep'],
      preferences: {
        startupPage: 'home',
        lastVisitedTab: 'home',
        showMemoriesOnHome: true,
        showRecentDocumentsOnHome: true,
        showDocumentPreviewsOnHome: true,
        dismissedSuggestions: [],
        setStartupPage: vi.fn(),
        recordVisitedTab: vi.fn(),
        setShowMemoriesOnHome: vi.fn(),
        setShowRecentDocumentsOnHome: vi.fn(),
        setShowDocumentPreviewsOnHome: vi.fn(),
        dismissSuggestion: vi.fn(),
        restoreDismissedSuggestions: vi.fn()
      } as unknown as React.ComponentProps<typeof HomePanel>['preferences'],
      searchQuery: '',
      onSearchChange: vi.fn(),
      onSearchSubmit: vi.fn(),
      onPickPhotoFromComputer: vi.fn(),
      onOpenLibraryPhotoPicker: vi.fn(),
      onNavigateTab: vi.fn(),
      onOpenIdentityGallery: vi.fn(),
      onOpenBackupRestore: vi.fn(),
      onBrowseAllFiles: vi.fn(),
      onFindSimilarPhoto: vi.fn(),
      onDismissPrepBanner: vi.fn(),
      viewMode: 'gallery',
      onSetViewMode: vi.fn(),
      ...overrides
    }
    return { ...render(<HomePanel {...props} />), props }
  }

  it('renders search, People & Pets portraits, recent photos/videos with duration, memories, recent documents, backup status, and Browse all files', async () => {
    const { props } = renderHome()

    await waitFor(() => {
      expect(screen.getByTestId('home-people-row')).toBeTruthy()
    })

    const searchInput = screen.getByPlaceholderText('Search photos, people, pets and documents')
    expect(searchInput).toBeTruthy()
    expect(screen.getByText('Dobby')).toBeTruthy()
    expect(screen.getByText('0:12')).toBeTruthy()
    expect(screen.getByText('One year ago')).toBeTruthy()
    expect(screen.getByText('receipt.pdf')).toBeTruthy()
    expect(screen.getByText('Backup completed today')).toBeTruthy()

    // Clicking portrait opens that stable identity
    fireEvent.click(screen.getByTestId('home-person-card-id-dobby-dog'))
    expect(props.onOpenIdentityGallery).toHaveBeenCalledWith('id-dobby-dog')

    // Opening a memory shows MemoryGalleryView
    fireEvent.click(screen.getByTestId('home-memory-open-one_year_ago:2025-12-18'))
    await waitFor(() => {
      expect(screen.getByTestId('memory-gallery-view')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('memory-gallery-back-btn'))

    // Dismissing a memory calls homeDismissMemory
    fireEvent.click(screen.getByTestId('home-memory-dismiss-one_year_ago:2025-12-18'))
    await waitFor(() => {
      expect(window.api.homeDismissMemory).toHaveBeenCalledWith({
        memoryKey: 'one_year_ago:2025-12-18'
      })
    })

    // Browse all files opens All Items
    fireEvent.click(screen.getByTestId('home-browse-all-files-btn'))
    expect(props.onBrowseAllFiles).toHaveBeenCalled()
  })

  it('offers deterministic identity disambiguation when searching duplicate names without replacing search submit', async () => {
    vi.mocked(window.api.lookupNamedIdentities).mockResolvedValue({
      items: [
        { ...makeOverview().peopleRow.namedIdentities[0]!, matchedAlias: null },
        {
          ...makeOverview().peopleRow.namedIdentities[0]!,
          id: 'id-dobby-cat',
          species: 'cat',
          photoCount: 3,
          matchedAlias: 'Dobbs'
        }
      ]
    })

    const onOpenIdentityGallery = vi.fn()
    renderHome({
      searchQuery: 'Dobby',
      onOpenIdentityGallery
    })

    await waitFor(() => {
      expect(screen.getByTestId('people-lookup-dropdown')).toBeTruthy()
    })
    expect(screen.getByTestId('people-lookup-option-id-dobby-dog')).toBeTruthy()
    expect(screen.getByTestId('people-lookup-option-id-dobby-cat')).toBeTruthy()

    fireEvent.click(screen.getByTestId('people-lookup-option-id-dobby-cat'))
    expect(onOpenIdentityGallery).toHaveBeenCalledWith('id-dobby-cat')
  })

  it('shows unnamed groups invitation without requiring recognition, hides Memories/Documents when disabled in preferences, and never displays green protected backup when catalog_only_warning', async () => {
    vi.mocked(window.api.homeGetOverview).mockResolvedValue(
      makeOverview({
        libraryState: 'catalog_only',
        peopleRow: {
          namedIdentities: [],
          totalNamedCount: 0,
          unnamedGroupCount: 3,
          needsReviewCount: 0,
          recognitionEnabled: true,
          recognitionModelReady: true
        },
        recentMedia: {
          datedItems: [],
          recentlyAddedItems: makeOverview().recentMedia.datedItems.slice(0, 1),
          totalMediaCount: 1,
          unknownCaptureDateCount: 1
        },
        backupStatus: {
          state: 'catalog_only_warning',
          headline: '1 item is not in a backup vault yet',
          detail: 'Originals are cataloged only.',
          actionLabel: 'Set up backup',
          catalogedItemCount: 1,
          verifiedVaultCopyCount: 0,
          backedUpVaultCopyCount: 0,
          unprotectedItemCount: 1,
          lastVerifiedAtMs: null,
          hasConfiguredDestination: false,
          activeJobProgressText: null
        },
        suggestions: [
          {
            id: 'backup_unprotected',
            kind: 'backup_unprotected',
            title: '1 item is not in a backup vault yet',
            description: 'Back up your files.',
            actionLabel: 'Set up backup',
            critical: true,
            dismissible: false,
            count: 1
          },
          {
            id: 'finish_search_setup',
            kind: 'finish_search_setup',
            title: 'Finish optional smart search setup',
            description: 'Download search models.',
            actionLabel: 'Search settings',
            critical: false,
            dismissible: true
          }
        ]
      })
    )

    const { props } = renderHome({
      preferences: {
        startupPage: 'home',
        lastVisitedTab: 'home',
        showMemoriesOnHome: false,
        showRecentDocumentsOnHome: false,
        showDocumentPreviewsOnHome: false,
        dismissedSuggestions: [],
        setStartupPage: vi.fn(),
        recordVisitedTab: vi.fn(),
        setShowMemoriesOnHome: vi.fn(),
        setShowRecentDocumentsOnHome: vi.fn(),
        setShowDocumentPreviewsOnHome: vi.fn(),
        dismissSuggestion: vi.fn(),
        restoreDismissedSuggestions: vi.fn()
      } as unknown as React.ComponentProps<typeof HomePanel>['preferences']
    })

    await waitFor(() => {
      expect(screen.getByText('We found people and pets in your photos.')).toBeTruthy()
    })

    expect(screen.getByTestId('home-add-names-btn')).toBeTruthy()
    expect(screen.getByText('Recently added')).toBeTruthy()
    expect(screen.queryByTestId('home-memories-section')).toBeNull()
    expect(screen.queryByTestId('home-recent-documents-section')).toBeNull()

    const backupBar = screen.getByTestId('home-backup-status-bar')
    expect(backupBar.getAttribute('data-status-state')).toBe('catalog_only_warning')

    // Critical suggestion has NO dismiss button; optional suggestion DOES
    expect(screen.queryByTestId('home-suggestion-dismiss-backup_unprotected')).toBeNull()
    fireEvent.click(screen.getByTestId('home-suggestion-dismiss-finish_search_setup'))
    expect(props.preferences.dismissSuggestion).toHaveBeenCalledWith('finish_search_setup')
  })

  it('ignores stale out-of-order async overview responses during rapid reloads', async () => {
    let resolveFirst!: (val: HomeOverviewResponse) => void
    let resolveSecond!: (val: HomeOverviewResponse) => void
    const firstPromise = new Promise<HomeOverviewResponse>((r) => {
      resolveFirst = r
    })
    const secondPromise = new Promise<HomeOverviewResponse>((r) => {
      resolveSecond = r
    })

    vi.mocked(window.api.homeGetOverview)
      .mockReturnValueOnce(firstPromise)
      .mockReturnValueOnce(secondPromise)

    const { rerender, props } = renderHome({ peopleDataVersion: 0 })
    rerender(<HomePanel {...props} peopleDataVersion={1} />)

    await act(async () => {
      resolveSecond(
        makeOverview({
          peopleRow: {
            ...makeOverview().peopleRow,
            namedIdentities: [
              {
                ...makeOverview().peopleRow.namedIdentities[0]!,
                displayName: 'Latest Dobby'
              }
            ]
          }
        })
      )
    })

    await waitFor(() => {
      expect(screen.getByText('Latest Dobby')).toBeTruthy()
    })

    await act(async () => {
      resolveFirst(
        makeOverview({
          peopleRow: {
            ...makeOverview().peopleRow,
            namedIdentities: [
              {
                ...makeOverview().peopleRow.namedIdentities[0]!,
                displayName: 'Stale Dobby'
              }
            ]
          }
        })
      )
    })

    expect(screen.getByText('Latest Dobby')).toBeTruthy()
    expect(screen.queryByText('Stale Dobby')).toBeNull()
  })
})
