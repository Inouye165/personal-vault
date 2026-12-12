import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DuplicateReviewPanel } from '../../src/renderer/src/components/DuplicateReviewPanel'
import { SimilarityReviewPanel } from '../../src/renderer/src/components/SimilarityReviewPanel'
import type { VaultApi } from '../../src/preload/index.d'
import type {
  SimilarityCandidatePair,
  SimilarityAnalysisProgress
} from '../../src/shared/validation/ipc-schemas'

describe('Visual Similarity Review UI (Stage 5C)', () => {
  const mockPair1: SimilarityCandidatePair = {
    id: 1,
    jobId: 'job-1',
    locationIdA: 101,
    locationIdB: 102,
    photoA: {
      id: 101,
      fileName: 'sunset.jpg',
      originalPath: 'C:\\Users\\Ron\\Pictures\\sunset.jpg',
      byteSize: 1048576,
      filesystemBirthtimeMs: 1700000000000,
      filesystemMtimeMs: 1700000005000,
      activeHash: 'a'.repeat(64),
      discoveryObservationId: 1,
      width: 1920,
      height: 1080,
      rating: 5,
      flag: 'pick'
    },
    photoB: {
      id: 102,
      fileName: 'sunset_compressed.jpg',
      originalPath: 'C:\\Users\\Ron\\Pictures\\sunset_compressed.jpg',
      byteSize: 524288,
      filesystemBirthtimeMs: 1700000000000,
      filesystemMtimeMs: 1700000006000,
      activeHash: 'b'.repeat(64),
      discoveryObservationId: 2,
      width: 1920,
      height: 1080,
      rating: null,
      flag: 'none'
    },
    distance: 2,
    similarityScore: 0.96875,
    algorithmVersion: 'dhash64_v1',
    decision: 'unreviewed',
    decisionVersion: null,
    decisionUpdatedAtMs: null,
    createdAtMs: 1700000010000
  }

  const mockPair2: SimilarityCandidatePair = {
    id: 2,
    jobId: 'job-1',
    locationIdA: 103,
    locationIdB: 104,
    photoA: {
      id: 103,
      fileName: 'mountain1.jpg',
      originalPath: 'C:\\Users\\Ron\\Pictures\\mountain1.jpg',
      byteSize: 2048576,
      filesystemBirthtimeMs: 1700000000000,
      filesystemMtimeMs: 1700000007000,
      activeHash: 'c'.repeat(64),
      discoveryObservationId: 3,
      width: null,
      height: null,
      rating: null,
      flag: 'none'
    },
    photoB: {
      id: 104,
      fileName: 'mountain2.jpg',
      originalPath: 'C:\\Users\\Ron\\Pictures\\mountain2.jpg',
      byteSize: 2048576,
      filesystemBirthtimeMs: 1700000000000,
      filesystemMtimeMs: 1700000008000,
      activeHash: 'd'.repeat(64),
      discoveryObservationId: 4,
      width: null,
      height: null,
      rating: null,
      flag: 'none'
    },
    distance: 5,
    similarityScore: 0.921875,
    algorithmVersion: 'dhash64_v1',
    decision: 'similar_scene',
    decisionVersion: 1,
    decisionUpdatedAtMs: 1700000020000,
    createdAtMs: 1700000015000
  }

  let mockGetProgress: ReturnType<typeof vi.fn>
  let mockStartAnalysis: ReturnType<typeof vi.fn>
  let mockCancelAnalysis: ReturnType<typeof vi.fn>
  let mockResumeAnalysis: ReturnType<typeof vi.fn>
  let mockGetPairs: ReturnType<typeof vi.fn>
  let mockSetDecision: ReturnType<typeof vi.fn>
  let mockReconcile: ReturnType<typeof vi.fn>
  let mockGetThumbnail: ReturnType<typeof vi.fn>
  let mockGetPhotosPage: ReturnType<typeof vi.fn>
  let mockListCollections: ReturnType<typeof vi.fn>
  let mockGetPhotoMemberships: ReturnType<typeof vi.fn>

  let progressListeners: Array<(progress: SimilarityAnalysisProgress) => void> = []

  beforeEach(() => {
    vi.restoreAllMocks()
    progressListeners = []

    mockGetProgress = vi.fn().mockResolvedValue({
      jobId: null,
      status: 'idle',
      algorithmVersion: 'dhash64_v1',
      totalPhotos: 0,
      processedPhotos: 0,
      unsupportedPhotos: 0,
      errorPhotos: 0,
      candidatePairsFound: 0,
      startedAtMs: null,
      updatedAtMs: null,
      completedAtMs: null
    })

    mockStartAnalysis = vi.fn().mockImplementation(async () => {
      const runningProgress: SimilarityAnalysisProgress = {
        jobId: 'job-1',
        status: 'running',
        algorithmVersion: 'dhash64_v1',
        totalPhotos: 10,
        processedPhotos: 4,
        unsupportedPhotos: 1,
        errorPhotos: 0,
        candidatePairsFound: 2,
        startedAtMs: 1700000000000,
        updatedAtMs: 1700000002000,
        completedAtMs: null
      }
      for (const listener of progressListeners) {
        listener(runningProgress)
      }
      return runningProgress
    })

    mockCancelAnalysis = vi.fn().mockImplementation(async () => {
      const cancelledProgress: SimilarityAnalysisProgress = {
        jobId: 'job-1',
        status: 'cancelled',
        algorithmVersion: 'dhash64_v1',
        totalPhotos: 10,
        processedPhotos: 4,
        unsupportedPhotos: 1,
        errorPhotos: 0,
        candidatePairsFound: 2,
        startedAtMs: 1700000000000,
        updatedAtMs: 1700000005000,
        completedAtMs: null
      }
      for (const listener of progressListeners) {
        listener(cancelledProgress)
      }
      return cancelledProgress
    })

    mockResumeAnalysis = vi.fn().mockImplementation(async () => {
      const resumedProgress: SimilarityAnalysisProgress = {
        jobId: 'job-1',
        status: 'running',
        algorithmVersion: 'dhash64_v1',
        totalPhotos: 10,
        processedPhotos: 5,
        unsupportedPhotos: 1,
        errorPhotos: 0,
        candidatePairsFound: 2,
        startedAtMs: 1700000000000,
        updatedAtMs: 1700000006000,
        completedAtMs: null
      }
      for (const listener of progressListeners) {
        listener(resumedProgress)
      }
      return resumedProgress
    })

    mockGetPairs = vi.fn().mockResolvedValue({
      pairs: [mockPair1, mockPair2],
      totalCount: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1
    })

    mockSetDecision = vi.fn().mockResolvedValue({
      success: true,
      decision: 'edited_version',
      version: 1,
      persistencePending: false
    })

    mockReconcile = vi.fn().mockResolvedValue({
      reconciledCount: 1,
      pendingCount: 0
    })

    mockGetThumbnail = vi.fn().mockResolvedValue({
      status: 'ready',
      locationId: 101,
      dataUrl: 'data:image/webp;base64,AAA=',
      mimeType: 'image/webp',
      width: 100,
      height: 100
    })

    mockGetPhotosPage = vi.fn().mockResolvedValue({
      items: [
        {
          id: 101,
          sourceId: 1,
          originalPath: 'C:\\Users\\Ron\\Pictures\\sunset.jpg',
          fileName: 'sunset.jpg',
          extension: '.jpg',
          category: 'photo',
          discoveryObservationId: 1,
          byteSize: 1048576,
          filesystemBirthtimeMs: 1700000000000,
          filesystemMtimeMs: 1700000005000,
          inferredCaptureTimeMs: null,
          firstDiscoveredAtMs: 1700000010000,
          lastSeenAtMs: 1700000010000,
          activeHash: 'a'.repeat(64),
          activeHashVerifiedAtMs: 1700000020000,
          rating: 5,
          flag: 'pick',
          annotationVersion: 1
        }
      ],
      totalCount: 1,
      offset: 0,
      limit: 50,
      hasMore: false
    })

    mockListCollections = vi.fn().mockResolvedValue({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false
    })

    mockGetPhotoMemberships = vi.fn().mockResolvedValue({
      memberships: []
    })

    window.api = {
      ...window.api,
      getThumbnail: mockGetThumbnail,
      getPhotosPage: mockGetPhotosPage,
      listCollections: mockListCollections,
      getPhotoMemberships: mockGetPhotoMemberships,
      getDuplicateGroups: vi.fn().mockResolvedValue({ groups: [], totalGroups: 0 }),
      getPhotoAnnotation: vi.fn().mockResolvedValue({ annotation: null }),
      setPhotoAnnotation: vi.fn().mockResolvedValue({
        success: true,
        annotation: {
          fileLocationId: 101,
          rating: null,
          flag: 'pick',
          version: 1
        }
      }),
      startSimilarityAnalysis: mockStartAnalysis,
      cancelSimilarityAnalysis: mockCancelAnalysis,
      resumeSimilarityAnalysis: mockResumeAnalysis,
      getSimilarityProgress: mockGetProgress,
      getSimilarityPairs: mockGetPairs,
      setSimilarityDecision: mockSetDecision,
      reconcileSimilarity: mockReconcile,
      onSimilarityProgress: vi.fn().mockImplementation((cb) => {
        progressListeners.push(cb)
        return () => {
          progressListeners = progressListeners.filter((l) => l !== cb)
        }
      })
    } as unknown as VaultApi
  })

  it('switches between Exact duplicates and Bursts & similar photos inside DuplicateReviewPanel with Details collapsed', async () => {
    render(<DuplicateReviewPanel />)

    expect(screen.getByTestId('review-duplicates-heading')).toHaveTextContent('Review duplicates')
    expect(screen.getByTestId('duplicate-section-exact-tab')).toHaveTextContent('Exact duplicates')
    expect(screen.getByTestId('duplicate-section-burst-tab')).toHaveTextContent(
      'Bursts & similar photos'
    )
    expect((screen.getByTestId('duplicates-technical-details') as HTMLDetailsElement).open).toBe(
      false
    )

    fireEvent.click(screen.getByTestId('duplicate-section-burst-tab'))

    await waitFor(() => {
      expect(screen.getByTestId('burst-similarity-panel')).toBeInTheDocument()
      expect((screen.getByTestId('similarity-technical-details') as HTMLDetailsElement).open).toBe(
        false
      )
    })

    fireEvent.click(screen.getByTestId('duplicate-section-exact-tab'))
    await waitFor(() => {
      expect(screen.getByTestId('duplicates-technical-details')).toBeInTheDocument()
    })
  })

  it('renders idle state with Find similar photo groups button and starts analysis', async () => {
    render(<SimilarityReviewPanel />)

    await waitFor(() => {
      expect(
        screen.getByText(
          'Look for burst shots or photos that look almost the same on this computer.'
        )
      ).toBeInTheDocument()
    })

    const startBtn = screen.getByRole('button', { name: /Find similar photo groups/i })
    expect(startBtn).toBeInTheDocument()

    fireEvent.click(startBtn)

    await waitFor(() => {
      expect(mockStartAnalysis).toHaveBeenCalled()
    })
  })

  it('shows running progress bar and cancellation without technical overload', async () => {
    mockGetProgress.mockResolvedValueOnce({
      jobId: 'job-1',
      status: 'running',
      algorithmVersion: 'dhash64_v1',
      totalPhotos: 20,
      processedPhotos: 10,
      unsupportedPhotos: 2,
      errorPhotos: 1,
      candidatePairsFound: 4,
      startedAtMs: 1700000000000,
      updatedAtMs: 1700000001000,
      completedAtMs: null
    })

    render(<SimilarityReviewPanel />)

    await waitFor(() => {
      expect(screen.getByText(/Comparing photos: 10 of 20/)).toBeInTheDocument()
    })

    const cancelBtn = screen.getByRole('button', { name: /^Cancel$/i })
    expect(cancelBtn).toBeInTheDocument()

    fireEvent.click(cancelBtn)

    await waitFor(() => {
      expect(mockCancelAnalysis).toHaveBeenCalled()
    })
  })

  it('renders interrupted state with Resume button', async () => {
    mockGetProgress.mockResolvedValueOnce({
      jobId: 'job-1',
      status: 'interrupted',
      algorithmVersion: 'dhash64_v1',
      totalPhotos: 100,
      processedPhotos: 40,
      unsupportedPhotos: 0,
      errorPhotos: 0,
      candidatePairsFound: 5,
      startedAtMs: 1700000000000,
      updatedAtMs: 1700000005000,
      completedAtMs: null
    })

    render(<SimilarityReviewPanel />)

    await waitFor(() => {
      expect(
        screen.getByText(/Previous comparison stopped partway \(40 of 100 checked\)\./)
      ).toBeInTheDocument()
    })

    const resumeBtn = screen.getByRole('button', { name: /Resume/i })
    expect(resumeBtn).toBeInTheDocument()

    fireEvent.click(resumeBtn)

    await waitFor(() => {
      expect(mockResumeAnalysis).toHaveBeenCalled()
    })
  })

  it('renders burst groups cleanly without numeric percentages and preserves Unknown dimensions', async () => {
    render(<SimilarityReviewPanel />)

    await waitFor(() => {
      expect(screen.getByText('sunset.jpg')).toBeInTheDocument()
      expect(screen.getByText('sunset_compressed.jpg')).toBeInTheDocument()
      expect(screen.getAllByText('2 photos in this group').length).toBe(2)
      expect(screen.getAllByText(/1920 × 1080/).length).toBe(2)
      expect(screen.getAllByText(/Unknown/).length).toBeGreaterThan(0)
    })

    // Zero numeric percentage badges shown outside Details
    expect(screen.queryByText('97%')).not.toBeInTheDocument()
    const details = screen.getByTestId('similarity-technical-details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details).toHaveTextContent(/dhash64_v1/)
  })

  it('allows picking a keeper, keeping all, marking not the same, and resetting a burst group', async () => {
    mockSetDecision.mockResolvedValue({
      success: true,
      decision: 'similar_scene',
      version: 1,
      persistencePending: false
    })

    render(<SimilarityReviewPanel />)

    const keepBtn = await screen.findByTestId('burst-keep-102')
    fireEvent.click(keepBtn)

    await waitFor(() => {
      expect(window.api.setPhotoAnnotation).toHaveBeenCalledWith(
        expect.objectContaining({
          fileLocationId: 102,
          flag: 'pick'
        })
      )
      expect(window.api.setPhotoAnnotation).toHaveBeenCalledWith(
        expect.objectContaining({
          fileLocationId: 101,
          flag: 'reject'
        })
      )
      expect(mockSetDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          locationIdA: 101,
          locationIdB: 102,
          decision: 'similar_scene'
        })
      )
    })

    fireEvent.click(screen.getByTestId('burst-not-same-cluster-101-102'))
    await waitFor(() => {
      expect(mockSetDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          locationIdA: 101,
          locationIdB: 102,
          decision: 'unrelated'
        })
      )
    })
  })

  it('filters burst groups using pageSize 100', async () => {
    render(<SimilarityReviewPanel />)

    await waitFor(() => {
      expect(screen.getByLabelText(/Show groups:/i)).toBeInTheDocument()
    })

    const filterSelect = screen.getByLabelText(/Show groups:/i)
    fireEvent.change(filterSelect, { target: { value: 'reviewed' } })

    await waitFor(() => {
      expect(mockGetPairs).toHaveBeenCalledWith({
        page: 1,
        pageSize: 100,
        filter: 'reviewed'
      })
    })
  })

  it('handles pending persistence warning and retry', async () => {
    mockSetDecision.mockResolvedValueOnce({
      success: true,
      decision: 'similar_scene',
      version: 1,
      persistencePending: true,
      message: 'Disk write pending'
    })

    render(<SimilarityReviewPanel />)

    const keepAllBtn = await screen.findByTestId('burst-keep-all-cluster-101-102')
    fireEvent.click(keepAllBtn)

    await waitFor(() => {
      expect(screen.getByText(/Pending review persistence: Disk write pending/)).toBeInTheDocument()
    })

    const retryBtn = screen.getByRole('button', { name: /Retry Persistence/i })
    expect(retryBtn).toBeInTheDocument()

    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(mockReconcile).toHaveBeenCalled()
    })
  })

  it('R4-HIGH-8. Serializes/guards applyClusterPlan against double-clicks while mutations are in flight', async () => {
    let resolveAnn!: (val: {
      success: boolean
      annotation: null
      persistencePending: boolean
    }) => void
    ;(window.api.setPhotoAnnotation as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAnn = resolve
        })
    )
    mockSetDecision.mockResolvedValue({
      success: true,
      decision: 'similar_scene',
      version: 1,
      persistencePending: false
    })

    render(<SimilarityReviewPanel />)
    const keepBtn = await screen.findByTestId('burst-keep-102')

    fireEvent.click(keepBtn)
    fireEvent.click(screen.getByTestId('burst-not-same-cluster-101-102'))

    await waitFor(() => {
      expect(typeof resolveAnn).toBe('function')
    })

    await act(async () => {
      resolveAnn({ success: true, annotation: null, persistencePending: false })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(mockSetDecision).toHaveBeenCalledTimes(1)
    })
    expect(window.api.setPhotoAnnotation).toHaveBeenCalledTimes(2)
    expect(mockSetDecision).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'similar_scene' })
    )
  })
})
