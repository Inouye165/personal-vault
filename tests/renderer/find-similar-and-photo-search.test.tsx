// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'

function makePhoto(id: number, fileName = `IMG_${2040 + id}.jpg`): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:/photos/${fileName}`,
    fileName,
    extension: '.jpg',
    category: 'photo',
    mediaKind: 'photo',
    discoveryObservationId: id,
    byteSize: 1024 * id,
    filesystemBirthtimeMs: 1700000000000,
    filesystemMtimeMs: 1700000000000,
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

function createMockApi(overrides: Record<string, unknown> = {}) {
  const refPhoto = makePhoto(1, 'IMG_2041.jpg')
  const matchA = makePhoto(2, 'IMG_2042.jpg')
  const matchB = makePhoto(3, 'IMG_2043.jpg')
  const photos = [refPhoto, matchA, matchB]

  return {
    getAppInfo: vi.fn().mockResolvedValue({
      name: 'Personal Vault',
      version: '0.1.0',
      platform: 'win32',
      isPackaged: false
    }),
    getVaultStatus: vi.fn().mockResolvedValue({ sourceCount: 1, itemCount: 3, isReady: true }),
    setTab: vi.fn().mockResolvedValue(true),
    getLatestScanJob: vi.fn().mockResolvedValue({ job: null }),
    getActiveScanJob: vi.fn().mockResolvedValue({ job: null }),
    onScanProgress: vi.fn().mockReturnValue(() => {}),
    onMediaLibraryUpdated: vi.fn().mockReturnValue(() => {}),
    onUpdateState: vi.fn().mockReturnValue(() => {}),
    getUpdateState: vi.fn().mockResolvedValue({ configured: false, phase: 'idle' }),
    getPhotosPage: vi.fn().mockResolvedValue({
      items: photos,
      totalCount: photos.length,
      offset: 0,
      limit: 120,
      hasMore: false
    }),
    getThumbnail: vi.fn().mockResolvedValue({
      locationId: 1,
      status: 'ready',
      dataUrl: 'data:image/jpeg;base64,ZmFrZQ=='
    }),
    getOriginalPhoto: vi.fn().mockResolvedValue({
      locationId: 1,
      status: 'ready',
      dataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
      sourceKind: 'original'
    }),
    getCollections: vi.fn().mockResolvedValue({ collections: [] }),
    getPhotoMemberships: vi.fn().mockResolvedValue({ items: [], totalCount: 0, hasMore: false }),
    getPhotoMetadataDetail: vi.fn().mockResolvedValue({ detail: null }),
    getPhotoMetadataFacets: vi.fn().mockResolvedValue({ cameras: [], lenses: [], fileTypes: [] }),
    getPhotoMetadataProgress: vi.fn().mockResolvedValue({
      jobId: null,
      status: 'idle',
      totalPhotos: 0,
      processedPhotos: 0,
      failedPhotos: 0,
      unsupportedPhotos: 0,
      coverage: { totalCount: 3, unprocessedCount: 0, readyCount: 3, staleCount: 0, errorCount: 0 }
    }),
    onPhotoMetadataProgress: vi.fn().mockReturnValue(() => {}),
    getSemanticModelStatus: vi.fn().mockResolvedValue({
      state: 'ready',
      modelId: 'Xenova/clip-vit-base-patch32',
      downloadedBytes: 0,
      requiredBytes: 100,
      currentArtifact: null,
      error: null
    }),
    onSemanticModelStatus: vi.fn().mockReturnValue(() => {}),
    getSemanticIndexProgress: vi.fn().mockResolvedValue({
      jobId: null,
      status: 'completed',
      totalPhotos: 3,
      processedPhotos: 3,
      failedPhotos: 0,
      unsupportedPhotos: 0,
      currentIndexedPhotos: 3,
      totalCatalogPhotos: 3,
      lastError: null
    }),
    onSemanticIndexProgress: vi.fn().mockReturnValue(() => {}),
    pickQueryPhoto: vi.fn().mockResolvedValue({
      canceled: false,
      queryToken: 'tok-computer-1',
      fileName: 'beach_sunset_external.jpg',
      previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ=='
    }),
    searchByPhoto: vi.fn().mockImplementation(async ({ source }) => ({
      items: [
        { photo: matchA, score: 0.94, rank: 1 },
        { photo: matchB, score: 0.87, rank: 2 }
      ],
      totalMatched: 2,
      eligibleCount: 2,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 24,
      hasMore: false,
      queryLatencyMs: 8,
      modelStatus: 'ready',
      reference:
        source.kind === 'library'
          ? { kind: 'library', fileLocationId: source.fileLocationId, fileName: 'IMG_2041.jpg' }
          : {
              kind: 'external',
              fileName: 'beach_sunset_external.jpg',
              previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ=='
            }
    })),
    ...overrides
  }
}

describe('Find similar & Search with a photo UX flows', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    Reflect.deleteProperty(window, 'api')
  })

  it('triggers Find similar from a photo card "..." menu and from MediaViewerModal, pinning original without percentages', async () => {
    const api = createMockApi()
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    // Navigate to Photos tab
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Photos' }))
    })

    const menuBtn = await screen.findByTestId('photo-card-menu-btn-1')
    await act(async () => {
      fireEvent.click(menuBtn)
    })

    const findSimilarItem = await screen.findByTestId('photo-find-similar-btn-1')
    await act(async () => {
      fireEvent.click(findSimilarItem)
    })

    expect(await screen.findByTestId('similar-photos-heading')).toHaveTextContent(
      'Photos similar to IMG_2041.jpg'
    )
    expect(screen.getByTestId('similar-reference-photo')).toHaveTextContent('IMG_2041.jpg')
    expect(screen.getByTestId('similar-photos-grid')).toHaveTextContent('IMG_2042.jpg')
    // No numeric percentages shown
    expect(screen.getByTestId('similar-photos-view')).not.toHaveTextContent(/%/)

    // Clicking Back to all photos clears filter and restores normal browsing
    await act(async () => {
      fireEvent.click(screen.getByTestId('back-to-all-photos-btn'))
    })
    expect(screen.queryByTestId('similar-photos-view')).not.toBeInTheDocument()

    // Open viewer and trigger Find similar from viewer toolbar
    const thumbBtn = await screen.findByTestId('photo-open-btn-1')
    await act(async () => {
      fireEvent.click(thumbBtn)
    })
    const viewerFindSimilar = await screen.findByTestId('viewer-find-similar-btn')
    await act(async () => {
      fireEvent.click(viewerFindSimilar)
    })
    expect(await screen.findByTestId('similar-photos-heading')).toHaveTextContent(
      'Photos similar to IMG_2041.jpg'
    )
  })

  it('supports Search with a photo from computer and from library in the main search box', async () => {
    const api = createMockApi()
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })

    // Navigate to Home (People & Pets is the default landing page)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    })

    // Pick a photo from this computer (via Home search bar)
    await act(async () => {
      fireEvent.click(screen.getByTestId('home-search-with-photo-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('search-with-photo-computer-btn'))
    })

    expect(api.pickQueryPhoto).toHaveBeenCalledTimes(1)
    expect(await screen.findByTestId('similar-photos-heading')).toHaveTextContent(
      'Photos similar to beach_sunset_external.jpg'
    )
    expect(screen.getByTestId('similar-reference-photo')).toHaveTextContent(
      'beach_sunset_external.jpg'
    )

    // Pick a photo from your library via modal
    await act(async () => {
      fireEvent.click(screen.getByTestId('photos-search-with-photo-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('search-with-photo-library-btn'))
    })
    expect(await screen.findByTestId('library-photo-picker-modal')).toBeInTheDocument()
    const pickItem = await screen.findByTestId('library-photo-picker-item-1')
    await act(async () => {
      fireEvent.click(pickItem)
    })

    expect(screen.queryByTestId('library-photo-picker-modal')).not.toBeInTheDocument()
    expect(await screen.findByTestId('similar-photos-heading')).toHaveTextContent(
      'Photos similar to IMG_2041.jpg'
    )
  })

  it('shows inline setup notice with zero automatic downloads when visual search is unprovisioned', async () => {
    const downloadSpy = vi.fn()
    const api = createMockApi({
      downloadSemanticModel: downloadSpy,
      getSemanticModelStatus: vi.fn().mockResolvedValue({
        state: 'missing',
        modelId: 'Xenova/clip-vit-base-patch32',
        downloadedBytes: 0,
        requiredBytes: 100,
        currentArtifact: null,
        error: null
      }),
      searchByPhoto: vi.fn().mockResolvedValue({
        items: [],
        totalMatched: 0,
        eligibleCount: 0,
        unindexedCount: 3,
        staleCount: 0,
        corruptCount: 0,
        offset: 0,
        limit: 24,
        hasMore: false,
        queryLatencyMs: 2,
        modelStatus: 'unprovisioned',
        reference: { kind: 'external', fileName: 'external.jpg', previewDataUrl: null }
      })
    })
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('home-search-with-photo-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('search-with-photo-computer-btn'))
    })

    expect(await screen.findByTestId('similar-model-setup-notice')).toBeInTheDocument()
    expect(screen.getByTestId('similar-setup-photo-search-btn')).toBeInTheDocument()
    expect(downloadSpy).not.toHaveBeenCalled()
  })

  it('R4-HIGH-1 & R4-HIGH-2. Opens Details for off-page similar matches and does not re-run searchByPhoto on every indexCompletedCount tick', async () => {
    const offPageMatch = makePhoto(999, 'IMG_OFFPAGE_999.jpg')
    let indexListener: ((p: Record<string, unknown>) => void) | null = null
    const searchByPhoto = vi.fn().mockResolvedValue({
      items: [{ photo: offPageMatch, score: 0.91 }],
      totalMatched: 1,
      eligibleCount: 5,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 24,
      hasMore: false,
      queryLatencyMs: 3,
      modelStatus: 'ready',
      reference: { kind: 'external', fileName: 'query.jpg', previewDataUrl: null }
    })
    const api = createMockApi({
      searchByPhoto,
      onSemanticIndexProgress: vi.fn((cb: (p: Record<string, unknown>) => void) => {
        indexListener = cb
        return () => {
          indexListener = null
        }
      })
    })
    ;(window as unknown as { api: unknown }).api = api

    await act(async () => {
      render(<App />)
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('home-search-with-photo-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('search-with-photo-computer-btn'))
    })

    await screen.findByText('IMG_OFFPAGE_999.jpg')

    // Transition to running indexing once, then emit repeated count increments (1 -> 2 -> 3 -> 4):
    // must NOT re-query searchByPhoto on every indexCompletedCount increment
    await act(async () => {
      indexListener?.({
        jobId: 'idx-1',
        status: 'running',
        modelId: 'Xenova/clip-vit-base-patch32',
        modelCommit: '1',
        preprocessingVersion: 'v1',
        totalPhotos: 5,
        processedPhotos: 1,
        reusedPhotos: 0,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        pendingPhotos: 4,
        totalCatalogPhotos: 5,
        currentIndexedPhotos: 1,
        startedAtMs: 1000,
        updatedAtMs: 1001,
        completedAtMs: null,
        lastError: null
      })
    })
    const callsWhileRunning = searchByPhoto.mock.calls.length

    await act(async () => {
      for (const completed of [2, 3, 4]) {
        indexListener?.({
          jobId: 'idx-1',
          status: 'running',
          modelId: 'Xenova/clip-vit-base-patch32',
          modelCommit: '1',
          preprocessingVersion: 'v1',
          totalPhotos: 5,
          processedPhotos: completed,
          reusedPhotos: 0,
          unsupportedPhotos: 0,
          failedPhotos: 0,
          pendingPhotos: 5 - completed,
          totalCatalogPhotos: 5,
          currentIndexedPhotos: completed,
          startedAtMs: 1000,
          updatedAtMs: 1000 + completed,
          completedAtMs: null,
          lastError: null
        })
      }
    })
    expect(searchByPhoto).toHaveBeenCalledTimes(callsWhileRunning)

    // Clicking Details on off-page match #999 must open Photograph Details for IMG_OFFPAGE_999.jpg
    await act(async () => {
      fireEvent.click(screen.getByTestId(`photo-card-menu-btn-${offPageMatch.id}`))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId(`photo-details-btn-${offPageMatch.id}`))
    })
    expect(
      await screen.findByRole('complementary', { name: /Photograph Details/i })
    ).toHaveTextContent('IMG_OFFPAGE_999.jpg')
  })
})
