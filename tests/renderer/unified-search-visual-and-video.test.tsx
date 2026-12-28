import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DocVisualSearchSection } from '../../src/renderer/src/components/DocVisualSearchSection'
import { VideoSearchSection } from '../../src/renderer/src/components/VideoSearchSection'

describe('Phase 2 & 3 Regression: VideoSearchSection & DocVisualSearchSection', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as { api?: unknown }).api
  })

  it('requires onPlayVideoAt callback, renders in unified-videos-section, handles 0ms and timestamped clicks, and reports count/status', async () => {
    const onPlayVideoAt = vi.fn()
    const onStatusChange = vi.fn()

    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 2,
        indexedVideos: 2,
        pendingVideos: 0,
        totalKeyframes: 5
      }),
      searchVideos: vi.fn().mockResolvedValue({
        modelReady: true,
        matches: [
          {
            fileLocationId: 101,
            originalFilename: 'clip-01.mp4',
            originalPath: 'D:\\test\\clip-01.mp4',
            durationMs: 6000,
            bestTimestampMs: 3000,
            matchReason: 'Matched scene around 0:03'
          },
          {
            fileLocationId: 102,
            originalFilename: 'clip-02.mp4',
            originalPath: 'D:\\test\\clip-02.mp4',
            durationMs: 3000,
            bestTimestampMs: 0,
            matchReason: 'Matched scene around 0:00'
          }
        ]
      })
    }

    render(
      <VideoSearchSection
        query="buffalo"
        onPlayVideoAt={onPlayVideoAt}
        onStatusChange={onStatusChange}
      />
    )

    const section = await screen.findByTestId('unified-videos-section')
    expect(section.id).toBe('unified-videos-section')

    const match1 = await screen.findByTestId('video-search-match-101')
    const match2 = await screen.findByTestId('video-search-match-102')

    fireEvent.click(match1)
    expect(onPlayVideoAt).toHaveBeenCalledWith(
      expect.objectContaining({ fileLocationId: 101, bestTimestampMs: 3000 }),
      match1
    )

    // Timestamp 0ms must be preserved cleanly (never dropped as falsy)
    fireEvent.click(match2)
    expect(onPlayVideoAt).toHaveBeenCalledWith(
      expect.objectContaining({ fileLocationId: 102, bestTimestampMs: 0 }),
      match2
    )

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith(
        expect.objectContaining({ count: 2, searching: false, error: null })
      )
    })
  })

  it('reports document picture visual-only matches and status without silent suppression', async () => {
    const onSelectDocument = vi.fn()
    const onStatusChange = vi.fn()

    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getDocVisualCoverage: vi.fn().mockResolvedValue({
        totalCandidates: 2,
        indexedDocuments: 2,
        pendingDocuments: 0,
        totalEmbeddings: 3
      }),
      searchDocumentsVisual: vi.fn().mockResolvedValue({
        modelReady: true,
        coverage: {
          totalCandidates: 2,
          indexedDocuments: 2,
          pendingDocuments: 0,
          totalEmbeddings: 3
        },
        matches: [
          {
            fileLocationId: 201,
            originalPath: 'D:\\test\\doc-01.pdf',
            originalFilename: 'doc-01.pdf',
            extension: '.pdf',
            sourceKind: 'pdf_page',
            pageNumber: 2,
            imageRef: 'page:2',
            provenanceLabel: 'Found in image on page 2'
          }
        ]
      })
    }

    render(
      <DocVisualSearchSection
        query="buffalo"
        onSelectDocument={onSelectDocument}
        onStatusChange={onStatusChange}
      />
    )

    const hit = await screen.findByTestId('doc-visual-match-201')
    expect(hit.textContent).toContain('Found in image on page 2')
    fireEvent.click(hit)
    expect(onSelectDocument).toHaveBeenCalledWith(201)

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith(
        expect.objectContaining({ count: 1, searching: false, error: null })
      )
    })
  })

  it('reports genuine zero count and clears searching when query returns empty', async () => {
    const onStatusChange = vi.fn()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage: vi.fn().mockResolvedValue({
        totalVideos: 1,
        indexedVideos: 1,
        pendingVideos: 0,
        totalKeyframes: 2
      }),
      searchVideos: vi.fn().mockResolvedValue({ modelReady: true, matches: [] })
    }

    render(
      <VideoSearchSection
        query="nonexistent-xyz"
        onPlayVideoAt={vi.fn()}
        onStatusChange={onStatusChange}
      />
    )

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith(
        expect.objectContaining({ count: 0, searching: false, error: null, cancelled: false })
      )
    })
  })
})
