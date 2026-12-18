// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type {
  DuplicateGroupSummary,
  PhotoItem,
  ScanJobProgress,
  SimilarityCandidatePair
} from '../../src/shared/validation/ipc-schemas'

function makePhoto(id: number, fileName = `group_dinner_0${id}.jpg`): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:/photos/${fileName}`,
    fileName,
    extension: '.jpg',
    category: 'photo',
    mediaKind: 'photo',
    discoveryObservationId: id,
    byteSize: 2048 + id,
    filesystemBirthtimeMs: 1700000000000 + id * 1000,
    filesystemMtimeMs: 1700000000000 + id * 1000,
    inferredCaptureTimeMs: null,
    firstDiscoveredAtMs: 1700000000000,
    lastSeenAtMs: 1700000000000,
    activeHash: null,
    activeHashVerifiedAtMs: null,
    rating: null,
    flag: 'none',
    annotationVersion: 0
  }
}

function makeSampleGroup(
  sha = 'a'.repeat(64),
  reviewStatus: 'unreviewed' | 'reviewed' = 'unreviewed'
): DuplicateGroupSummary {
  return {
    sha256: sha,
    byteSize: 4096,
    fileCount: 2,
    groupSignature: 'sig-1',
    reviewStatus,
    preferredLocationId: null,
    hasStaleDecision: false,
    reviewedAtMs: null,
    previewLocations: [
      {
        id: 11,
        sourceId: 1,
        originalPath: 'D:/photos/a.jpg',
        normalizedPath: 'd:/photos/a.jpg',
        fileName: 'a.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 4096,
        filesystemBirthtimeMs: 1700000000000,
        filesystemMtimeMs: 1700000000000,
        inferredCaptureTimeMs: null,
        firstDiscoveredAtMs: 1700000000000,
        lastSeenAtMs: 1700000000000,
        activeHash: sha,
        activeHashVerifiedAtMs: 1700000001000,
        discoveryObservationId: 11
      },
      {
        id: 12,
        sourceId: 1,
        originalPath: 'D:/photos/b.jpg',
        normalizedPath: 'd:/photos/b.jpg',
        fileName: 'b.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 4096,
        filesystemBirthtimeMs: 1700000000000,
        filesystemMtimeMs: 1700000000000,
        inferredCaptureTimeMs: null,
        firstDiscoveredAtMs: 1700000000000,
        lastSeenAtMs: 1700000000000,
        activeHash: sha,
        activeHashVerifiedAtMs: 1700000001000,
        discoveryObservationId: 12
      }
    ],
    truncatedLocations: false
  }
}

function makeBurstPair(idA: number, idB: number): SimilarityCandidatePair {
  return {
    id: idA * 100 + idB,
    jobId: 'sim-1',
    locationIdA: idA,
    locationIdB: idB,
    photoA: {
      id: idA,
      fileName: `group_dinner_0${idA}.jpg`,
      originalPath: `D:/photos/group_dinner_0${idA}.jpg`,
      byteSize: 4096 + idA,
      filesystemBirthtimeMs: 1700000000000,
      filesystemMtimeMs: 1700000000000,
      activeHash: `${idA}`.padEnd(64, 'a'),
      discoveryObservationId: idA,
      width: 640,
      height: 480,
      rating: null,
      flag: 'none'
    },
    photoB: {
      id: idB,
      fileName: `group_dinner_0${idB}.jpg`,
      originalPath: `D:/photos/group_dinner_0${idB}.jpg`,
      byteSize: 4096 + idB,
      filesystemBirthtimeMs: 1700000000000,
      filesystemMtimeMs: 1700000000000,
      activeHash: `${idB}`.padEnd(64, 'b'),
      discoveryObservationId: idB,
      width: 640,
      height: 480,
      rating: null,
      flag: 'none'
    },
    distance: 2,
    similarityScore: 0.96,
    algorithmVersion: 'dhash64_v1',
    decision: 'unreviewed',
    decisionVersion: null,
    decisionUpdatedAtMs: null,
    createdAtMs: 1700000000000
  }
}

function createMockApi(overrides: Record<string, unknown> = {}) {
  const photos = [makePhoto(1), makePhoto(2)]
  const scanListeners: Array<(progress: ScanJobProgress) => void> = []

  const api = {
    getAppInfo: vi.fn().mockResolvedValue({
      name: 'Personal Vault',
      version: '0.1.0',
      platform: 'win32',
      isPackaged: false
    }),
    getVaultStatus: vi.fn().mockResolvedValue({ sourceCount: 1, itemCount: 2, isReady: true }),
    setTab: vi.fn().mockResolvedValue(true),
    getLatestScanJob: vi.fn().mockResolvedValue({ job: null }),
    getActiveScanJob: vi.fn().mockResolvedValue({ job: null }),
    selectRoots: vi.fn().mockResolvedValue({ cancelled: false, rootPaths: ['D:/photos'] }),
    startScan: vi.fn().mockResolvedValue({
      success: true,
      job: {
        jobId: 10,
        status: 'running',
        phase: 'hashing',
        roots: ['D:/photos'],
        discoveredCount: 2,
        hashedCount: 0,
        totalFilesToHash: 2,
        totalBytes: 8192,
        hashedBytes: 0,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1700000000000,
        updatedAtMs: 1700000001000,
        completedAtMs: null
      }
    }),
    pauseScan: vi.fn(),
    resumeScan: vi.fn(),
    cancelScan: vi.fn(),
    dismissScanJob: vi.fn().mockResolvedValue({ success: true }),
    onScanProgress: vi.fn().mockImplementation((cb: (progress: ScanJobProgress) => void) => {
      scanListeners.push(cb)
      return () => {
        const idx = scanListeners.indexOf(cb)
        if (idx >= 0) scanListeners.splice(idx, 1)
      }
    }),
    onMediaLibraryUpdated: vi.fn().mockReturnValue(() => {}),
    onUpdateState: vi.fn().mockReturnValue(() => {}),
    getUpdateState: vi.fn().mockResolvedValue({ configured: false, phase: 'idle' }),
    getPhotosPage: vi.fn().mockResolvedValue({
      items: photos,
      totalCount: 2,
      offset: 0,
      limit: 50,
      hasMore: false
    }),
    getThumbnail: vi.fn().mockResolvedValue({
      locationId: 1,
      status: 'ready',
      dataUrl: 'data:image/jpeg;base64,ZmFrZQ=='
    }),
    getCollections: vi.fn().mockResolvedValue({ collections: [] }),
    getPhotoMemberships: vi.fn().mockResolvedValue({ collectionIds: [] }),
    getPhotoMetadataDetail: vi.fn().mockResolvedValue({ detail: null }),
    getPhotoMetadataFacets: vi.fn().mockResolvedValue({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false
    }),
    getPhotoMetadataProgress: vi.fn().mockResolvedValue({
      jobId: null,
      status: 'idle',
      totalPhotos: 2,
      processedPhotos: 0,
      failedPhotos: 0,
      unsupportedPhotos: 0,
      coverage: {
        totalCount: 2,
        unprocessedCount: 0,
        extractedCount: 2,
        noMetadataCount: 0,
        failedCount: 0,
        unavailableCount: 0,
        unsupportedCount: 0,
        staleCount: 0
      }
    }),
    onPhotoMetadataProgress: vi.fn().mockReturnValue(() => {}),
    getSemanticModelStatus: vi.fn().mockResolvedValue({
      state: 'ready',
      modelId: 'Xenova/clip-vit-base-patch32@6b7c5237',
      modelCommit: '6b7c5237',
      modelManifestSha256: 'abc',
      preprocessingVersion: 'v1',
      dimensions: 512,
      downloadedBytes: 0,
      requiredBytes: 100,
      currentArtifact: null,
      verifiedAtMs: 1700000000000,
      error: null,
      lastReplacementError: null
    }),
    onSemanticModelStatus: vi.fn().mockReturnValue(() => {}),
    getSemanticIndexProgress: vi.fn().mockResolvedValue({
      jobId: null,
      status: 'completed',
      totalPhotos: 2,
      processedPhotos: 2,
      failedPhotos: 0,
      unsupportedPhotos: 0,
      currentIndexedPhotos: 2,
      totalCatalogPhotos: 2,
      lastError: null
    }),
    onSemanticIndexProgress: vi.fn().mockReturnValue(() => {}),
    searchUnifiedPhotos: vi.fn().mockResolvedValue({
      items: [{ photo: photos[0], score: 0.9, rank: 1 }],
      totalMatched: 1,
      eligibleCount: 1,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 20,
      hasMore: false,
      queryLatencyMs: 5,
      truncated: false,
      tokenCount: 2,
      modelStatus: 'ready',
      status: 'ready',
      queryInterpretation: null
    }),
    searchUnifiedDocuments: vi.fn().mockResolvedValue({
      items: [],
      totalMatched: 0,
      eligibleCount: 0,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 20,
      hasMore: false,
      queryLatencyMs: 4,
      modelStatus: 'ready',
      status: 'ready'
    }),
    getDocumentsPage: vi.fn().mockResolvedValue({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false
    }),
    getDocumentExtensionFacets: vi.fn().mockResolvedValue({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false
    }),
    searchPhotosMetadataAware: vi.fn().mockResolvedValue({
      items: [{ photo: photos[0], score: 0.9, rank: 1 }],
      totalCount: 1,
      totalMatched: 1,
      eligibleCount: 1,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false,
      queryLatencyMs: 6,
      searchMode: 'hybrid',
      visualModelStatus: 'ready',
      interpretedFilters: {},
      clarification: null
    }),
    getDuplicateGroups: vi.fn().mockResolvedValue({
      items: [],
      totalCount: 0,
      totalLibraryCount: 0,
      unhashedFileCount: 0,
      connectedRoots: ['D:/photos'],
      offset: 0,
      limit: 20,
      hasMore: false
    }),
    getDuplicateGroupMembers: vi.fn().mockResolvedValue({
      sha256: 'a'.repeat(64),
      byteSize: 4096,
      groupSignature: 'sig-1',
      reviewStatus: 'unreviewed',
      preferredLocationId: null,
      hasStaleDecision: false,
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false
    }),
    setDuplicateReview: vi.fn(),
    getSimilarityProgress: vi.fn().mockResolvedValue({
      jobId: 'sim-1',
      status: 'completed',
      algorithmVersion: 'dhash64_v1',
      totalPhotos: 7,
      processedPhotos: 7,
      errorPhotos: 0,
      unsupportedPhotos: 0,
      candidatePairsFound: 6,
      startedAtMs: 1700000000000,
      updatedAtMs: 1700000001000,
      completedAtMs: 1700000002000
    }),
    getSimilarityPairs: vi.fn().mockResolvedValue({
      pairs: [makeBurstPair(1, 2)],
      totalCount: 1,
      page: 1,
      pageSize: 100,
      totalPages: 1
    }),
    getPhotoAnnotation: vi.fn().mockResolvedValue({ annotation: null }),
    setPhotoAnnotation: vi.fn().mockResolvedValue({
      success: true,
      annotation: {
        fileLocationId: 1,
        rating: null,
        flag: 'pick',
        version: 1,
        persistencePending: false
      },
      persistencePending: false
    }),
    setSimilarityDecision: vi.fn().mockResolvedValue({
      success: true,
      decision: 'similar_scene',
      version: 1,
      persistencePending: false
    }),
    emitScanProgress(progress: ScanJobProgress) {
      for (const listener of scanListeners) listener(progress)
    },
    ...overrides
  }
  return api
}

describe('Review duplicates navigation, empty states, and preserved view state', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    Reflect.deleteProperty(window, 'api')
  })

  it('keeps 6 primary sidebar destinations in order plus Settings at bottom without Duplicate files', async () => {
    const api = createMockApi()
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    const primaryLabels = Array.from(
      document.querySelectorAll('.sidebar .nav-section .nav-item')
    ).map((el) => el.textContent?.trim())
    expect(primaryLabels).toEqual([
      'Home',
      'Photos',
      'People & Pets',
      'Documents',
      'Favorites',
      'Collections'
    ])
    const bottomLabels = Array.from(
      document.querySelectorAll('.sidebar .sidebar-bottom-nav .nav-item')
    ).map((el) => el.textContent?.trim())
    expect(bottomLabels).toEqual(['Settings'])
    expect(screen.queryByRole('button', { name: 'Duplicate files' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'All Items' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Backup & Restore' })).not.toBeInTheDocument()
  })

  it('opens Review duplicates from Home "..." menu, preserves active search & restores focus on Back', async () => {
    const api = createMockApi()
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    // Navigate to Browse all files from Settings or run a search via Favorites header searchbar to verify unified search + Back restoration
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Favorites' }))
    })
    const searchInput = screen.getByRole('searchbox', { name: /search/i })
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: 'dinner' } })
      fireEvent.keyDown(searchInput, { key: 'Enter', code: 'Enter' })
    })
    expect(await screen.findByTestId('unified-search-heading')).toBeInTheDocument()

    const menuTrigger = screen.getByTestId('app-menu-btn')
    await act(async () => {
      fireEvent.click(menuTrigger)
    })

    const reviewItem = screen.getByTestId('menu-review-duplicates')
    expect(reviewItem).toHaveTextContent('Review duplicates')
    expect(screen.queryByTestId('menu-review-bursts')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(reviewItem)
    })

    expect(await screen.findByTestId('review-duplicates-heading')).toHaveTextContent(
      'Review duplicates'
    )
    expect(screen.getByTestId('duplicate-section-exact-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByTestId('duplicate-section-exact-tab')).toHaveTextContent('Exact duplicates')
    expect(screen.getByTestId('duplicate-section-burst-tab')).toHaveTextContent(
      'Bursts & similar photos'
    )

    // No unlabeled icon-only refresh button
    expect(
      screen.queryByRole('button', { name: /refresh duplicate groups/i })
    ).not.toBeInTheDocument()

    // Click Back to return to All Items, preserving query and restoring focus to "..." button
    await act(async () => {
      fireEvent.click(screen.getByTestId('review-duplicates-back-btn'))
    })

    expect(screen.queryByTestId('review-duplicates-heading')).not.toBeInTheDocument()
    expect(screen.getByTestId('unified-search-heading')).toBeInTheDocument()
    expect((screen.getByRole('searchbox', { name: /search/i }) as HTMLInputElement).value).toBe(
      'dinner'
    )
    expect(document.activeElement).toBe(screen.getByTestId('app-menu-btn'))
  })

  it('opens Bursts & similar photos from Photos "..." menu, keeps Find similar on cards, persists keepers, and restores Photos state & focus on Back', async () => {
    const api = createMockApi()
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Photos' }))
    })

    // Set a media filter and photo search so Back restoration is verified
    await act(async () => {
      fireEvent.click(await screen.findByTestId('media-filter-photo'))
    })
    const photoSearch = screen.getByRole('textbox', { name: /search photos/i })
    await act(async () => {
      fireEvent.change(photoSearch, { target: { value: 'group' } })
      fireEvent.submit(photoSearch.closest('form')!)
    })

    // Find similar still lives on individual photo cards
    await act(async () => {
      fireEvent.click(await screen.findByTestId('photo-card-menu-btn-1'))
    })
    expect(screen.getByTestId('photo-find-similar-btn-1')).toBeInTheDocument()

    // Open Photos "..." menu -> Review bursts and similar photos
    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    const burstMenuItem = screen.getByTestId('menu-review-bursts')
    expect(burstMenuItem).toHaveTextContent('Review bursts and similar photos')
    expect(screen.queryByTestId('menu-review-duplicates')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(burstMenuItem)
    })

    expect(await screen.findByTestId('review-duplicates-heading')).toHaveTextContent(
      'Review duplicates'
    )
    expect(screen.getByTestId('duplicate-section-burst-tab')).toHaveAttribute(
      'aria-selected',
      'true'
    )

    // Keeper selection saves flag + pair decision
    const keepBtn = await screen.findByTestId('burst-keep-1')
    await act(async () => {
      fireEvent.click(keepBtn)
    })
    expect(api.setPhotoAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({ fileLocationId: 1, flag: 'pick' })
    )
    expect(api.setPhotoAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({ fileLocationId: 2, flag: 'reject' })
    )
    expect(api.setSimilarityDecision).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'similar_scene' })
    )

    // Back restores Photos filter, search query, and trigger focus
    await act(async () => {
      fireEvent.click(screen.getByTestId('review-duplicates-back-btn'))
    })
    expect(screen.getByTestId('media-filter-photo')).toHaveAttribute('aria-pressed', 'true')
    expect(
      (screen.getByRole('textbox', { name: /search photos/i }) as HTMLInputElement).value
    ).toBe('group')
    expect(document.activeElement).toBe(screen.getByTestId('app-menu-btn'))

    // Keyboard ArrowDown on trigger opens the menu and moves focus to Review bursts and similar photos
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('app-menu-btn'), { key: 'ArrowDown' })
    })
    expect(document.activeElement).toBe(screen.getByTestId('menu-review-bursts'))
  })

  it('shows one clean empty-library state without 0 counter or filters, hides search setup status, offers Scan for duplicates only when needed, and auto-refreshes after scan', async () => {
    const sampleGroup = makeSampleGroup()
    let libraryGroups: DuplicateGroupSummary[] = []
    let unhashedCount = 3

    const api = createMockApi({
      getDuplicateGroups: vi.fn().mockImplementation(async () => ({
        items: libraryGroups,
        totalCount: libraryGroups.length,
        totalLibraryCount: libraryGroups.length,
        unhashedFileCount: unhashedCount,
        connectedRoots: ['D:/photos'],
        offset: 0,
        limit: 20,
        hasMore: false
      }))
    })
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('menu-review-duplicates'))
    })

    expect(await screen.findByTestId('exact-duplicates-empty-library')).toHaveTextContent(
      'No exact duplicates found.'
    )
    expect(screen.queryByText(/0 Duplicate Groups/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: /filter groups/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/no groups in this view/i)).not.toBeInTheDocument()

    // Small Details disclosure sits below result card with SHA-256 details
    const detailsEl = screen.getByTestId('duplicates-technical-details') as HTMLDetailsElement
    expect(detailsEl.open).toBe(false)
    expect(detailsEl).toHaveTextContent(/SHA-256/i)
    const emptyEl = screen.getByTestId('exact-duplicates-empty-library')
    expect(
      emptyEl.compareDocumentPosition(detailsEl) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    // Because unhashedCount > 0, "Scan for duplicates" action is offered & uses existing scan flow
    const scanBtn = screen.getByTestId('scan-for-duplicates-btn')
    expect(scanBtn).toHaveTextContent('Scan for duplicates')

    await act(async () => {
      fireEvent.click(scanBtn)
    })
    expect(api.startScan).toHaveBeenCalledWith({ roots: ['D:/photos'] })
    // Search setup status must NOT show on the cleanup screen
    expect(screen.queryByLabelText('Search setup')).not.toBeInTheDocument()

    // Simulate scan completion discovering an exact duplicate -> automatic refresh shows group
    libraryGroups = [sampleGroup]
    unhashedCount = 0
    await act(async () => {
      api.emitScanProgress({
        jobId: 10,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/photos'],
        discoveredCount: 2,
        hashedCount: 2,
        totalFilesToHash: 2,
        totalBytes: 8192,
        hashedBytes: 8192,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1700000000000,
        updatedAtMs: 1700000005000,
        completedAtMs: 1700000005000
      })
    })

    expect(await screen.findByText(/1 Duplicate Group/i)).toBeInTheDocument()
  })

  it('keeps filter controls reachable when an active filter has zero matches while the library has groups', async () => {
    const sampleGroup = makeSampleGroup()
    const api = createMockApi({
      getDuplicateGroups: vi.fn().mockImplementation(async ({ filter }) => ({
        items: filter === 'reviewed' ? [] : [sampleGroup],
        totalCount: filter === 'reviewed' ? 0 : 1,
        totalLibraryCount: 1,
        unhashedFileCount: 0,
        connectedRoots: ['D:/photos'],
        offset: 0,
        limit: 20,
        hasMore: false
      }))
    })
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('menu-review-duplicates'))
    })

    const filterGroup = await screen.findByRole('group', { name: /filter groups/i })
    await act(async () => {
      fireEvent.click(within(filterGroup).getByRole('button', { name: 'Reviewed' }))
    })

    // Filters stay visible and Show all groups brings back existing groups
    expect(screen.getByRole('group', { name: /filter groups/i })).toBeInTheDocument()
    expect(screen.getByTestId('exact-duplicates-empty-filter')).toBeInTheDocument()
    expect(screen.queryByTestId('exact-duplicates-empty-library')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /show all groups/i }))
    })
    expect(await screen.findByText(/1 Duplicate Group/i)).toBeInTheDocument()
  })
})
