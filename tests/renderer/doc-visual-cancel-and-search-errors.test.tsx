// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DocVisualSearchSection } from '../../src/renderer/src/components/DocVisualSearchSection'
import { useUnifiedSearch } from '../../src/renderer/src/hooks/useUnifiedSearch'
import type { DocVisualSearchResponse } from '../../src/shared/validation/video-doc-visual-schemas'

const COVERAGE = {
  totalCandidates: 5,
  indexedDocuments: 5,
  pendingDocuments: 0,
  totalEmbeddings: 5
}

describe('DocVisualSearchSection cancellation & useUnifiedSearch plain-language errors (A6 + A7)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    delete (window as { api?: unknown }).api
  })

  it('supports inline Cancel, repeated Cancel + Search again, stale result discard, and unmount abort', async () => {
    const resolvers: Array<(res: DocVisualSearchResponse) => void> = []
    const searchDocumentsVisual = vi.fn(
      () =>
        new Promise<DocVisualSearchResponse>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const cancelDocVisualOperation = vi.fn<(jobId: string) => Promise<boolean>>(async () => true)
    const onStatusChange = vi.fn()

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getDocVisualCoverage: vi.fn(async () => COVERAGE),
        searchDocumentsVisual,
        cancelDocVisualOperation
      }
    })

    const { rerender, unmount } = render(
      <DocVisualSearchSection query="buffalo" onStatusChange={onStatusChange} />
    )

    // 1. Wait for debounced search to start and show inline Cancel button
    const cancelBtn = await screen.findByTestId('doc-visual-cancel-btn')
    fireEvent.click(cancelBtn)

    await waitFor(() => {
      const notice = screen.getByTestId('doc-visual-cancelled')
      expect(notice.getAttribute('role')).toBe('status')
      expect(notice.textContent).toContain('Document picture search stopped.')
    })
    expect(cancelDocVisualOperation).toHaveBeenCalledTimes(1)
    expect(cancelDocVisualOperation.mock.calls[0]?.[0]).toMatch(/^doc-visual-search-/)

    // Stale resolution from cancelled call #1 must be discarded
    await act(async () => {
      resolvers[0]?.({
        modelReady: true,
        matches: [
          {
            fileLocationId: 999,
            originalPath: 'D:/docs/stale.pdf',
            originalFilename: 'stale.pdf',
            extension: '.pdf',
            sourceKind: 'pdf_page',
            pageNumber: 1,
            imageRef: 'page:1',
            provenanceLabel: 'Found in image on page 1'
          }
        ],
        totalCount: 1,
        offset: 0,
        limit: 20,
        hasMore: false,
        coverage: COVERAGE
      })
    })
    expect(screen.queryByTestId('doc-visual-match-999')).toBeNull()

    // 2. Click Search again -> cancel a second time -> Search again succeeds
    fireEvent.click(screen.getByTestId('doc-visual-search-again-btn'))
    const cancelBtn2 = await screen.findByTestId('doc-visual-cancel-btn')
    fireEvent.click(cancelBtn2)
    await waitFor(() => {
      expect(screen.getByTestId('doc-visual-cancelled')).toBeTruthy()
    })
    expect(cancelDocVisualOperation).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByTestId('doc-visual-search-again-btn'))
    await screen.findByTestId('doc-visual-cancel-btn')
    await act(async () => {
      resolvers[2]?.({
        modelReady: true,
        matches: [
          {
            fileLocationId: 42,
            originalPath: 'D:/docs/fresh.pdf',
            originalFilename: 'fresh.pdf',
            extension: '.pdf',
            sourceKind: 'pdf_page',
            pageNumber: 2,
            imageRef: 'page:2',
            provenanceLabel: 'Found in image on page 2'
          }
        ],
        totalCount: 1,
        offset: 0,
        limit: 20,
        hasMore: false,
        coverage: COVERAGE
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('doc-visual-match-42')).toBeTruthy()
    })

    // 3. Query change after a finished search does not send a spurious cancel
    rerender(<DocVisualSearchSection query="ocean" onStatusChange={onStatusChange} />)
    expect(cancelDocVisualOperation).toHaveBeenCalledTimes(2)

    // 4. Wait for 'ocean' IPC to dispatch, then unmount triggers cancel IPC for the new requestId
    await screen.findByTestId('doc-visual-cancel-btn')
    unmount()
    expect(cancelDocVisualOperation).toHaveBeenCalledTimes(3)
  })

  it('never leaks raw technical error strings into useUnifiedSearch error states', async () => {
    const rawSqlError =
      'SQLITE_ERROR: no such column x at C:\\Users\\Ron\\Private\\catalog.db token=secret999\n    at db.ts:10:5'
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        searchPhotosMetadataAware: vi.fn(async () => {
          throw new Error(rawSqlError)
        }),
        searchUnifiedPhotos: vi.fn(async () => {
          throw new Error(rawSqlError)
        }),
        getPhotosPage: vi.fn(async () => {
          throw new Error(rawSqlError)
        }),
        searchUnifiedDocuments: vi.fn(async () => {
          throw new Error(rawSqlError)
        }),
        getDocumentsPage: vi.fn(async () => {
          throw new Error(rawSqlError)
        }),
        cancelUnifiedSearch: vi.fn(async () => ({ cancelled: true })),
        getDocumentExtensionFacets: vi.fn(async () => ({ items: [], totalCount: 0 })),
        getPhotoMetadataFacets: vi.fn(async () => ({ items: [], totalCount: 0 }))
      }
    })

    const { result } = renderHook(() => useUnifiedSearch({ isSurfaceActive: true }))

    act(() => {
      result.current.submitSearch('sunset')
    })

    await waitFor(() => {
      expect(result.current.photos.semanticPhase).toBe('error')
      expect(result.current.photos.namePhase).toBe('error')
      expect(result.current.documents.semanticPhase).toBe('error')
      expect(result.current.documents.namePhase).toBe('error')
    })

    const exposed = [
      result.current.photos.semanticErrorMessage ?? '',
      result.current.photos.nameErrorMessage ?? '',
      result.current.documents.semanticErrorMessage ?? '',
      result.current.documents.nameErrorMessage ?? ''
    ]
    for (const msg of exposed) {
      expect(msg.length).toBeGreaterThan(10)
      expect(msg).not.toContain('SQLITE_ERROR')
      expect(msg).not.toContain('C:\\Users\\Ron')
      expect(msg).not.toContain('secret999')
      expect(msg).not.toContain('db.ts')
    }

    // Also exercise retryPhotos on the metadata-aware override path
    act(() => {
      result.current.updateInterpretedFilters({
        place: null,
        date: {
          mode: 'year',
          label: '2024',
          captureDateFrom: '2024-01-01',
          captureDateTo: '2024-12-31'
        },
        camera: null,
        visualTerms: null
      })
    })
    await waitFor(() => {
      expect(result.current.photos.nameErrorMessage).toBeTruthy()
    })
    expect(result.current.photos.nameErrorMessage).not.toContain('SQLITE_ERROR')
    expect(result.current.photos.nameErrorMessage).not.toContain('secret999')
    expect(result.current.photos.nameErrorMessage).not.toContain('C:\\Users\\Ron')

    act(() => {
      result.current.retryPhotos()
    })
    await waitFor(() => {
      expect(result.current.photos.nameErrorMessage).toBeTruthy()
    })
    expect(result.current.photos.nameErrorMessage).not.toContain('SQLITE_ERROR')
    expect(result.current.photos.nameErrorMessage).not.toContain('secret999')
    expect(result.current.photos.nameErrorMessage).not.toContain('C:\\Users\\Ron')
  })
})
