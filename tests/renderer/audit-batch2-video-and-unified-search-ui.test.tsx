// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VideoSearchSection } from '../../src/renderer/src/components/VideoSearchSection'
import { DocVisualSearchSection } from '../../src/renderer/src/components/DocVisualSearchSection'
import type { VideoSearchMatchDto } from '../../src/shared/validation/video-doc-visual-schemas'

function makeVideoMatch(id: number): VideoSearchMatchDto {
  return {
    fileLocationId: id,
    originalFilename: `video_${id}.mp4`,
    originalPath: `D:/samples/video_${id}.mp4`,
    durationMs: 600_000,
    bestTimestampMs: 1000,
    matchReason: '10:00 duration',
    inspectionState: 'not_checked'
  }
}

describe('Audit Batch 2 — Video & Doc Visual Search Pagination, Cancellation & Status UI (B4 + B7)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('paginates 13 videos with initial limit=12, Show more videos, dedup, accurate counts, and query reset', async () => {
    const all = Array.from({ length: 13 }, (_, i) => makeVideoMatch(i + 1))
    const searchVideos = vi.fn(async (_q: string, opts?: { limit?: number; offset?: number }) => {
      const offset = opts?.offset ?? 0
      const limit = opts?.limit ?? 12
      const slice = all.slice(offset, offset + limit)
      return {
        modelReady: true,
        matches: slice,
        totalCount: 13,
        offset,
        limit,
        hasMore: offset + slice.length < 13,
        dateBasisNotice: 'Dates shown reflect file modification time.'
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getVideoVisualCoverage: vi.fn(async () => ({
          totalVideos: 13,
          indexedVideos: 13,
          pendingVideos: 0,
          totalKeyframes: 13,
          pendingIdentityVideos: 0,
          failedIdentityVideos: 0,
          pendingHumanVideos: 0,
          pendingPetVideos: 0
        })),
        searchVideos,
        cancelVideoOperation: vi.fn(async () => true)
      }
    })

    const { rerender } = render(
      <VideoSearchSection query="longer than five minutes" onPlayVideoAt={vi.fn()} />
    )
    await waitFor(() => {
      expect(screen.getByTestId('video-search-showing-count').textContent).toBe('Showing 12 of 13')
    })
    expect(screen.getByTestId('video-search-date-basis-notice')).toBeTruthy()
    expect(screen.getByTestId('video-search-show-more-btn').textContent).toContain('1 more')

    await act(async () => {
      fireEvent.click(screen.getByTestId('video-search-show-more-btn'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('video-search-showing-count').textContent).toBe('Showing 13 of 13')
    })
    expect(screen.queryByTestId('video-search-show-more-btn')).toBeNull()

    // Clearing query resets state immediately
    rerender(<VideoSearchSection query="" onPlayVideoAt={vi.fn()} />)
    await waitFor(() => {
      expect(screen.queryByTestId('video-search-showing-count')).toBeNull()
    })
  })

  it('shows calm cancelled notice (role=status) and error Retry button (role=alert)', async () => {
    let call = 0
    const searchVideos = vi.fn(async () => {
      call += 1
      if (call === 1) {
        return {
          modelReady: true,
          matches: [],
          totalCount: 0,
          offset: 0,
          limit: 12,
          hasMore: false,
          cancelled: true
        }
      }
      if (call === 2) {
        throw new Error('backend boom')
      }
      return {
        modelReady: true,
        matches: [makeVideoMatch(1)],
        totalCount: 1,
        offset: 0,
        limit: 12,
        hasMore: false
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getVideoVisualCoverage: vi.fn(async () => ({
          totalVideos: 5,
          indexedVideos: 5,
          pendingVideos: 0,
          totalKeyframes: 5,
          pendingIdentityVideos: 0,
          failedIdentityVideos: 0,
          pendingHumanVideos: 0,
          pendingPetVideos: 0
        })),
        searchVideos,
        cancelVideoOperation: vi.fn(async () => true)
      }
    })

    const { rerender } = render(<VideoSearchSection query="q1" onPlayVideoAt={vi.fn()} />)
    await waitFor(() => {
      const node = screen.getByTestId('video-search-cancelled')
      expect(node.getAttribute('role')).toBe('status')
    })

    rerender(<VideoSearchSection query="q2" onPlayVideoAt={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByTestId('video-search-error').getAttribute('role')).toBe('alert')
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('video-search-retry-btn'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('video-search-match-1')).toBeTruthy()
    })
  })

  it('paginates DocVisualSearchSection with Show more and clears cleanly on empty query', async () => {
    const searchDocumentsVisual = vi.fn(
      async (_q: string, opts?: { limit?: number; offset?: number }) => {
        const offset = opts?.offset ?? 0
        const limit = opts?.limit ?? 20
        const total = 22
        const items = Array.from({ length: Math.min(limit, total - offset) }, (_, idx) => {
          const id = offset + idx + 1
          return {
            fileLocationId: id,
            originalPath: `D:/docs/doc_${id}.pdf`,
            originalFilename: `doc_${id}.pdf`,
            extension: '.pdf',
            sourceKind: 'pdf_page' as const,
            pageNumber: 1,
            imageRef: 'page:1',
            provenanceLabel: 'Found in image on page 1'
          }
        })
        return {
          modelReady: true,
          matches: items,
          totalCount: total,
          offset,
          limit,
          hasMore: offset + items.length < total,
          coverage: {
            totalCandidates: 22,
            indexedDocuments: 22,
            pendingDocuments: 0,
            totalEmbeddings: 22
          }
        }
      }
    )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getDocVisualCoverage: vi.fn(async () => ({
          totalCandidates: 22,
          indexedDocuments: 22,
          pendingDocuments: 0,
          totalEmbeddings: 22
        })),
        searchDocumentsVisual
      }
    })

    const { rerender } = render(<DocVisualSearchSection query="buffalo" />)
    await waitFor(() => {
      expect(screen.getByTestId('doc-visual-showing-count').textContent).toBe('Showing 20 of 22')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('doc-visual-show-more-btn'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('doc-visual-showing-count').textContent).toBe('Showing 22 of 22')
    })
    rerender(<DocVisualSearchSection query="" />)
    await waitFor(() => {
      expect(screen.queryByTestId('doc-visual-showing-count')).toBeNull()
    })
  })
})
