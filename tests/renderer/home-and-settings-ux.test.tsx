// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HomePanel } from '../../src/renderer/src/components/home/HomePanel'
import { HomeRecentMediaGrid } from '../../src/renderer/src/components/home/HomeRecentMediaGrid'
import { SettingsPanel } from '../../src/renderer/src/components/SettingsPanel'
import { ScanCompletionCard } from '../../src/renderer/src/components/ScanCompletionCard'
import type { HomeOverviewResponse } from '../../src/shared/validation/home-ipc-schemas'
import type { PhotoItem, VaultStatus } from '../../src/shared/validation/ipc-schemas'
import type { AppPreferencesState } from '../../src/renderer/src/hooks/useAppPreferences'
import type { ScanSearchPreparationState } from '../../src/renderer/src/hooks/useScanSearchPreparation'

function makePrefs(overrides: Partial<AppPreferencesState> = {}): AppPreferencesState {
  return {
    startupPage: 'people',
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
    recordVisitedTab: vi.fn(),
    ...overrides
  }
}

function makePhoto(id: number, fileName: string): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:\\photos\\${fileName}`,
    fileName,
    extension: '.jpg',
    category: 'photo',
    mediaKind: 'photo',
    discoveryObservationId: id,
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
  }
}

function makeOverview(overrides: Partial<HomeOverviewResponse> = {}): HomeOverviewResponse {
  return {
    libraryState: 'populated',
    sourceCount: 1,
    itemCount: 3,
    unavailableSources: [],
    isRecoveredCatalog: false,
    peopleRow: {
      namedIdentities: [],
      totalNamedCount: 0,
      unnamedGroupCount: 0,
      needsReviewCount: 0,
      recognitionEnabled: false,
      recognitionModelReady: false
    },
    recentMedia: {
      items: [makePhoto(1, 'vacation.jpg')],
      datedItems: [makePhoto(1, 'vacation.jpg')],
      recentlyAddedItems: [makePhoto(1, 'vacation.jpg')],
      mediaSort: 'recently_added',
      hasReliableDates: true,
      totalMediaCount: 1,
      unknownCaptureDateCount: 0
    },
    backupStatus: {
      state: 'needs_attention',
      headline: 'Your backup needs attention',
      detail: 'Your backup drive ran out of space.',
      actionLabel: 'Backup & Restore',
      catalogedItemCount: 3,
      verifiedVaultCopyCount: 3,
      backedUpVaultCopyCount: 1,
      unprotectedItemCount: 2,
      lastVerifiedAtMs: null,
      hasConfiguredDestination: true,
      activeJobProgressText: null
    },
    suggestions: [],
    ...overrides
  }
}

function makeVaultStatus(overrides: Partial<VaultStatus> = {}): VaultStatus {
  return {
    sourceCount: 1,
    itemCount: 3,
    isReady: true,
    ...overrides
  } as unknown as VaultStatus
}

describe('Home & Settings UX improvements (B3, B10)', () => {
  const originalApi = window.api

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    window.api = originalApi
  })

  it('surfaces critical backup failure near the top of Home above Your photos with a Fix backup action', async () => {
    const onOpenBackupRestore = vi.fn()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      homeGetOverview: vi.fn().mockResolvedValue(makeOverview()),
      homeGetSecondary: vi.fn().mockResolvedValue({
        memories: [],
        recentDocuments: [],
        totalDocumentCount: 0
      }),
      getThumbnail: vi.fn().mockResolvedValue({ status: 'pending', locationId: 1 })
    }

    render(
      <HomePanel
        vaultStatus={makeVaultStatus()}
        scanJobs={
          {
            job: null,
            selectedRoots: [],
            actionError: null,
            onSelectRoots: vi.fn().mockResolvedValue(false),
            onStartScan: vi.fn(),
            onPauseScan: vi.fn(),
            onResumeScan: vi.fn(),
            onCancelScan: vi.fn(),
            onDismissJob: vi.fn(),
            onClearRoots: vi.fn(),
            onClearJob: vi.fn()
          } as unknown as React.ComponentProps<typeof HomePanel>['scanJobs']
        }
        preferences={makePrefs()}
        searchQuery=""
        onSearchChange={vi.fn()}
        onSearchSubmit={vi.fn()}
        onPickPhotoFromComputer={vi.fn()}
        onOpenLibraryPhotoPicker={vi.fn()}
        onNavigateTab={vi.fn()}
        onOpenIdentityGallery={vi.fn()}
        onOpenBackupRestore={onOpenBackupRestore}
        onBrowseAllFiles={vi.fn()}
        onFindSimilarPhoto={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('home-backup-status-bar')).toBeInTheDocument()
    })

    const backupBars = screen.getAllByTestId('home-backup-status-bar')
    expect(backupBars).toHaveLength(1)
    expect(backupBars[0]).toHaveAttribute('role', 'alert')

    const photosSection = screen.getByTestId('home-recent-media-section')
    const order = backupBars[0]!.compareDocumentPosition(photosSection)
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const fixBtn = screen.getByRole('button', { name: 'Fix backup' })
    fireEvent.click(fixBtn)
    expect(onOpenBackupRestore).toHaveBeenCalledTimes(1)
  })

  it('never replaces Home with the empty welcome screen when usable items already exist', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      homeGetOverview: vi.fn().mockResolvedValue(makeOverview({ libraryState: 'empty' })),
      homeGetSecondary: vi.fn().mockResolvedValue({
        memories: [],
        recentDocuments: [],
        totalDocumentCount: 0
      }),
      getThumbnail: vi.fn().mockResolvedValue({ status: 'pending', locationId: 1 })
    }

    render(
      <HomePanel
        vaultStatus={makeVaultStatus({ itemCount: 3 })}
        scanJobs={
          {
            job: null,
            selectedRoots: [],
            actionError: null,
            onSelectRoots: vi.fn().mockResolvedValue(false),
            onStartScan: vi.fn(),
            onPauseScan: vi.fn(),
            onResumeScan: vi.fn(),
            onCancelScan: vi.fn(),
            onDismissJob: vi.fn(),
            onClearRoots: vi.fn(),
            onClearJob: vi.fn()
          } as unknown as React.ComponentProps<typeof HomePanel>['scanJobs']
        }
        preferences={makePrefs()}
        searchQuery=""
        onSearchChange={vi.fn()}
        onSearchSubmit={vi.fn()}
        onPickPhotoFromComputer={vi.fn()}
        onOpenLibraryPhotoPicker={vi.fn()}
        onNavigateTab={vi.fn()}
        onOpenIdentityGallery={vi.fn()}
        onOpenBackupRestore={vi.fn()}
        onBrowseAllFiles={vi.fn()}
        onFindSimilarPhoto={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('home-recent-media-section')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('home-empty-add-btn')).toBeNull()
  })

  it('shows calm Preview unavailable / File unavailable fallbacks when Home thumbnails fail to load', async () => {
    const getThumbnail = vi
      .fn()
      .mockResolvedValueOnce({ status: 'missing', locationId: 10, reason: 'ENOENT' })
      .mockResolvedValueOnce({ status: 'error', locationId: 11, reason: 'decode failed' })
    ;(window as unknown as { api: Record<string, unknown> }).api = { getThumbnail }

    render(
      <HomeRecentMediaGrid
        recentMedia={{
          items: [makePhoto(10, 'missing.jpg'), makePhoto(11, 'broken.jpg')],
          datedItems: [],
          recentlyAddedItems: [],
          mediaSort: 'recently_added',
          hasReliableDates: false,
          totalMediaCount: 2,
          unknownCaptureDateCount: 2
        }}
        onOpenPhotoViewer={vi.fn()}
        onSeeAllPhotos={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('home-media-fallback-10')).toHaveTextContent(/File unavailable/i)
      expect(screen.getByTestId('home-media-fallback-11')).toHaveTextContent(/Preview unavailable/i)
    })
  })

  it('uses plain-language Backup copy, maps ENOSPC without leaking it in ordinary view, and places the primary action inside the callout', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getBackupSummary: vi.fn().mockResolvedValue(null),
      listBackupDestinations: vi.fn().mockResolvedValue([
        {
          id: 1,
          destinationKey: 'local:dest',
          providerType: 'local_directory',
          displayName: 'USB Drive',
          isEnabled: true,
          lastVerifiedAtMs: null,
          createdAtMs: 1,
          updatedAtMs: 1
        }
      ]),
      listBackupJobs: vi.fn().mockResolvedValue({
        items: [
          {
            id: 99,
            status: 'failed',
            errorMessage: 'Write failed: no space left on device (ENOSPC)',
            completedObjectCount: 1,
            totalObjectCount: 5
          }
        ]
      }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null)
    }

    const onOpenBackupRestore = vi.fn()
    await act(async () => {
      render(
        <SettingsPanel
          sourceCount={1}
          preferences={makePrefs()}
          theme="light"
          onSelectTheme={vi.fn()}
          onOpenBackupRestore={onOpenBackupRestore}
          onBrowseAllFiles={vi.fn()}
          onOpenReviewDuplicates={vi.fn()}
          onOpenReviewBursts={vi.fn()}
        />
      )
    })

    // General startup page selector includes People & Pets and Home
    const startupSelect = screen.getByTestId('settings-startup-page-select') as HTMLSelectElement
    expect(startupSelect.value).toBe('people')
    expect(Array.from(startupSelect.options).map((o) => o.textContent)).toEqual([
      'People & Pets',
      'Home',
      'Photos',
      'Documents',
      'Favorites',
      'Albums',
      'Last page I visited'
    ])

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-cat-backup'))
    })

    const card = screen.getByTestId('settings-backup-card')
    expect(card.textContent).toMatch(/saved copies, library details, and tags/i)
    expect(card.textContent).not.toMatch(/vault copies, catalog, and annotations/i)
    expect(card.textContent).toMatch(/Your backup drive is full/i)

    // Raw ENOSPC code is tucked inside collapsed technical details, not in main status paragraph
    const alertCallout = card.querySelector('.settings-backup-status--danger')!
    expect(alertCallout).not.toBeNull()
    expect(alertCallout.querySelector('p')?.textContent).not.toMatch(/ENOSPC/)

    const fixBtn = screen.getByTestId('settings-open-backup-btn')
    expect(alertCallout.contains(fixBtn)).toBe(true)
    expect(fixBtn).toHaveTextContent('Fix backup')
    fireEvent.click(fixBtn)
    expect(onOpenBackupRestore).toHaveBeenCalledTimes(1)
  })

  it('never says "Your library is ready to browse" on ScanCompletionCard for 0 supported items and supports Dismiss', () => {
    const onDismiss = vi.fn()
    render(
      <ScanCompletionCard
        job={{
          jobId: 1,
          status: 'completed',
          phase: 'completed',
          roots: ['D:\\empty'],
          discoveredCount: 0,
          hashedCount: 0,
          totalFilesToHash: 0,
          totalBytes: 0,
          hashedBytes: 0,
          skippedCount: 2,
          errorCount: 0,
          errors: [],
          startedAtMs: 1,
          updatedAtMs: 2,
          completedAtMs: 2
        }}
        vaultStatus={{ sourceCount: 1, itemCount: 0, isReady: true } as unknown as VaultStatus}
        searchPrep={
          {
            plan: null,
            summary: { hasRequestedSetup: false, pillTone: 'neutral', pillLabel: '', headline: '' },
            photos: {
              kind: 'idle',
              statusPill: '',
              message: '',
              canRetry: false,
              detailError: null
            },
            documents: {
              kind: 'idle',
              statusPill: '',
              message: '',
              canRetry: false,
              detailError: null
            },
            retryPhotos: vi.fn(),
            retryDocuments: vi.fn()
          } as unknown as ScanSearchPreparationState
        }
        onContinueToLibrary={vi.fn()}
        onAddFolders={vi.fn()}
        onDismiss={onDismiss}
      />
    )

    expect(screen.queryByRole('heading', { name: 'Your library is ready to browse' })).toBeNull()
    expect(
      screen.getByRole('heading', {
        name: /No supported photos, videos, or documents were found/i
      })
    ).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('scan-completion-dismiss-btn'))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})
