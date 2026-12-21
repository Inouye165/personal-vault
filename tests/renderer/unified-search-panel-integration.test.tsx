// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UnifiedSearchPanel } from '../../src/renderer/src/components/UnifiedSearchPanel'
import type { UseUnifiedSearchResult } from '../../src/renderer/src/hooks/useUnifiedSearch'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'

function makePhotoItem(id: number, fileName: string, ext = '.mp4'): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:\\Fixtures\\${fileName}`,
    fileName,
    extension: ext,
    category: 'photo',
    discoveryObservationId: id,
    byteSize: 8192,
    filesystemBirthtimeMs: 1700000000000,
    filesystemMtimeMs: 1700000000000,
    inferredCaptureTimeMs: null,
    firstDiscoveredAtMs: 1700000000000,
    lastSeenAtMs: 1700000000000,
    activeHash: 'b'.repeat(64),
    activeHashVerifiedAtMs: 1700000000000,
    rating: null,
    flag: 'none',
    annotationVersion: 0
  }
}

function makeBaseSearch(overrides: Partial<UseUnifiedSearchResult> = {}): UseUnifiedSearchResult {
  return {
    hasActiveSearch: true,
    submittedQuery: 'buffalo',
    modality: 'all',
    viewMode: 'gallery',
    photoFilters: {
      dateMode: 'any',
      datePreset: 'any',
      year: null,
      exactDate: null,
      dateRangeStart: null,
      dateRangeEnd: null,
      folderPath: '',
      fileType: '',
      minRating: null,
      flaggedOnly: false,
      matchMode: 'any',
      hasPeople: null,
      hasPets: null
    } as unknown as UseUnifiedSearchResult['photoFilters'],
    documentFilters: {
      extension: '',
      folderPath: '',
      datePreset: 'any'
    } as unknown as UseUnifiedSearchResult['documentFilters'],
    photos: {
      semanticPhase: 'ready',
      semanticResponse: null,
      semanticErrorMessage: null,
      namePhase: 'ready',
      nameErrorMessage: null,
      mergedItems: [],
      displayedItems: [],
      exactTotal: 0,
      hasMore: false,
      isLoadingInitial: false,
      isLoadingMore: false,
      interpretedFilters: null,
      clarification: null
    },
    documents: {
      semanticPhase: 'ready',
      semanticResponse: null,
      semanticErrorMessage: null,
      namePhase: 'ready',
      nameErrorMessage: null,
      mergedItems: [],
      displayedItems: [],
      exactTotal: 0,
      hasMore: false,
      isLoadingInitial: false,
      isLoadingMore: false
    },
    combined: {
      displayedCount: 0,
      exactTotal: 0,
      isLoadingInitial: false
    },
    docExtensionFacets: [],
    photoFileTypeFacets: [],
    isSearchingAny: false,
    hasAnyQuickFilter: false,
    statusAnnouncement: '',
    submitSearch: vi.fn(),
    clearSearch: vi.fn(),
    setModality: vi.fn(),
    setViewMode: vi.fn(),
    updatePhotoFilters: vi.fn(),
    updateDocumentFilters: vi.fn(),
    resetQuickFilters: vi.fn(),
    showMorePhotos: vi.fn(),
    showMoreDocuments: vi.fn(),
    retryPhotos: vi.fn(),
    retryDocuments: vi.fn(),
    selectDisambiguatedSubjects: vi.fn(),
    removeSubjectFilter: vi.fn(),
    clearInterpretedFilter: vi.fn(),
    updateInterpretedFilters: vi.fn(),
    ...overrides
  }
}

describe('UnifiedSearchPanel integrated provider lifecycle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as { api?: unknown }).api
  })

  it('shows video-only matches without empty state, and surfaces visible error if authoritative mediaItem is missing', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 1,
        indexedVideos: 1,
        pendingVideos: 0,
        totalKeyframes: 3
      }),
      searchVideos: vi.fn().mockResolvedValue({
        modelReady: true,
        matches: [
          {
            fileLocationId: 77,
            originalFilename: 'clip-missing-meta.mp4',
            originalPath: 'D:\\Fixtures\\clip-missing-meta.mp4',
            durationMs: 5000,
            bestTimestampMs: 3000,
            matchReason: 'Matched scene around 0:03',
            mediaItem: null
          }
        ]
      }),
      getDocVisualCoverage: vi.fn().mockResolvedValue({
        totalCandidates: 0,
        indexedDocuments: 0,
        pendingDocuments: 0,
        totalEmbeddings: 0
      }),
      searchDocumentsVisual: vi.fn().mockResolvedValue({
        modelReady: true,
        coverage: {
          totalCandidates: 0,
          indexedDocuments: 0,
          pendingDocuments: 0,
          totalEmbeddings: 0
        },
        matches: []
      })
    }

    render(
      <UnifiedSearchPanel
        search={makeBaseSearch()}
        isMobileViewport={false}
        onNavigateTab={vi.fn()}
      />
    )

    const videoHit = await screen.findByTestId('video-search-match-77')
    expect(screen.queryByText(/No matching items/i)).toBeNull()
    expect(screen.getByTestId('unified-search-heading').textContent).not.toMatch(/No results/i)

    fireEvent.click(videoHit)
    const errBanner = await screen.findByTestId('unified-action-error')
    expect(errBanner.textContent).toContain('Could not load video details from your catalog')
  })

  it('keeps embedded PDF image-only matches visible when photos and text docs are empty', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 0,
        indexedVideos: 0,
        pendingVideos: 0,
        totalKeyframes: 0
      }),
      searchVideos: vi.fn().mockResolvedValue({ modelReady: true, matches: [] }),
      getDocVisualCoverage: vi.fn().mockResolvedValue({
        totalCandidates: 1,
        indexedDocuments: 1,
        pendingDocuments: 0,
        totalEmbeddings: 1
      }),
      searchDocumentsVisual: vi.fn().mockResolvedValue({
        modelReady: true,
        coverage: {
          totalCandidates: 1,
          indexedDocuments: 1,
          pendingDocuments: 0,
          totalEmbeddings: 1
        },
        matches: [
          {
            fileLocationId: 301,
            originalPath: 'D:\\Fixtures\\doc-01.pdf',
            originalFilename: 'doc-01.pdf',
            extension: '.pdf',
            sourceKind: 'pdf_page',
            pageNumber: 2,
            imageRef: 'page:2',
            provenanceLabel: 'Found in image on page 2'
          }
        ]
      }),
      openDocument: vi.fn().mockRejectedValue(new Error('Document unreadable'))
    }

    render(
      <UnifiedSearchPanel
        search={makeBaseSearch()}
        isMobileViewport={false}
        onNavigateTab={vi.fn()}
      />
    )

    const docHit = await screen.findByTestId('doc-visual-match-301')
    expect(docHit.textContent).toContain('Found in image on page 2')
    expect(screen.queryByText(/No matching items/i)).toBeNull()
    expect(screen.getByTestId('unified-search-heading').textContent).not.toMatch(/No results/i)

    fireEvent.click(docHit)
    const errBanner = await screen.findByTestId('unified-action-error')
    expect(errBanner.textContent).toContain('Could not open that document')
  })

  it('does not show No matching items while a visual/video provider has an error', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 1,
        indexedVideos: 1,
        pendingVideos: 0,
        totalKeyframes: 1
      }),
      searchVideos: vi.fn().mockRejectedValue(new Error('Video search temporarily unavailable')),
      getDocVisualCoverage: vi.fn().mockResolvedValue({
        totalCandidates: 0,
        indexedDocuments: 0,
        pendingDocuments: 0,
        totalEmbeddings: 0
      }),
      searchDocumentsVisual: vi.fn().mockResolvedValue({
        modelReady: true,
        coverage: {
          totalCandidates: 0,
          indexedDocuments: 0,
          pendingDocuments: 0,
          totalEmbeddings: 0
        },
        matches: []
      })
    }

    render(
      <UnifiedSearchPanel
        search={makeBaseSearch()}
        isMobileViewport={false}
        onNavigateTab={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.queryByText(/No matching items/i)).toBeNull()
    })
  })

  it('shows genuine empty state only when every provider finishes with zero matches and zero errors', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 1,
        indexedVideos: 1,
        pendingVideos: 0,
        totalKeyframes: 1
      }),
      searchVideos: vi.fn().mockResolvedValue({ modelReady: true, matches: [] }),
      getDocVisualCoverage: vi.fn().mockResolvedValue({
        totalCandidates: 1,
        indexedDocuments: 1,
        pendingDocuments: 0,
        totalEmbeddings: 1
      }),
      searchDocumentsVisual: vi.fn().mockResolvedValue({
        modelReady: true,
        coverage: {
          totalCandidates: 1,
          indexedDocuments: 1,
          pendingDocuments: 0,
          totalEmbeddings: 1
        },
        matches: []
      })
    }

    render(
      <UnifiedSearchPanel
        search={makeBaseSearch({ submittedQuery: 'zzznothing' })}
        isMobileViewport={false}
        onNavigateTab={vi.fn()}
      />
    )

    expect(await screen.findByText(/No matching items/i)).toBeTruthy()
  })

  it('wires real authoritative mediaItem when clicking a video result', async () => {
    const validMedia = makePhotoItem(88, 'clip-01.mp4')
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 1,
        indexedVideos: 1,
        pendingVideos: 0,
        totalKeyframes: 2
      }),
      searchVideos: vi.fn().mockResolvedValue({
        modelReady: true,
        matches: [
          {
            fileLocationId: 88,
            originalFilename: 'clip-01.mp4',
            originalPath: validMedia.originalPath,
            durationMs: 6000,
            bestTimestampMs: 3000,
            matchReason: 'Matched scene around 0:03',
            mediaItem: validMedia
          }
        ]
      }),
      getDocVisualCoverage: vi.fn().mockResolvedValue({
        totalCandidates: 0,
        indexedDocuments: 0,
        pendingDocuments: 0,
        totalEmbeddings: 0
      }),
      searchDocumentsVisual: vi.fn().mockResolvedValue({
        modelReady: true,
        coverage: {
          totalCandidates: 0,
          indexedDocuments: 0,
          pendingDocuments: 0,
          totalEmbeddings: 0
        },
        matches: []
      })
    }

    render(
      <UnifiedSearchPanel
        search={makeBaseSearch()}
        isMobileViewport={false}
        onNavigateTab={vi.fn()}
      />
    )

    const videoHit = await screen.findByTestId('video-search-match-88')
    fireEvent.click(videoHit)
    expect(screen.queryByTestId('unified-action-error')).toBeNull()
  })
})
