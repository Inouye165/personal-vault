import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentsPanel } from '../../src/renderer/src/components/DocumentsPanel'
import type {
  DocumentDetailItem,
  DocumentSummaryItem
} from '../../src/shared/validation/document-schemas'

function makeDoc(overrides: Partial<DocumentSummaryItem> = {}): DocumentSummaryItem {
  return {
    fileLocationId: 7,
    sourceId: 1,
    fileName: 'notes.docx',
    extension: '.docx',
    originalPath: 'D:\\docs\\notes.docx',
    byteSize: 1024,
    filesystemBirthtimeMs: null,
    filesystemMtimeMs: 1_700_000_000_000,
    firstDiscoveredAtMs: 1_700_000_001_000,
    lastSeenAtMs: 1_700_000_002_000,
    discoveryObservationId: 22,
    activeHash: null,
    activeHashVerifiedAtMs: null,
    extractionStatus: 'not_extracted',
    previewStatus: 'not_extracted',
    ...overrides
  }
}

function makeDetail(doc: DocumentSummaryItem): DocumentDetailItem {
  return {
    ...doc,
    sourceRootPath: 'D:\\docs',
    rawSnippet: null,
    extractedChars: 0,
    pageCount: null,
    ocrStatus: 'not_processed',
    errorMessage: null,
    classification: null
  } as unknown as DocumentDetailItem
}

describe('DocumentsPanel unassociated document notice', () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('shows a calm status notice when Windows opens an app picker and clears it on close', async () => {
    const doc = makeDoc()
    const noticeMsg =
      'Windows opened an app picker because no default app is set for this file type. Choose an app (such as Microsoft Word or LibreOffice Writer) to view or edit it.'
    const openDocument = vi.fn().mockResolvedValue({ error: null, notice: noticeMsg })

    window.api = {
      getDocumentsPage: vi.fn().mockResolvedValue({
        items: [doc],
        totalCount: 1,
        offset: 0,
        limit: 50
      }),
      getDocumentExtensionFacets: vi.fn().mockResolvedValue({ items: [], totalCount: 0 }),
      getDocumentDetail: vi.fn().mockResolvedValue({ item: makeDetail(doc) }),
      getDocumentPreview: vi.fn().mockResolvedValue({ preview: null }),
      getDocumentOcrState: vi.fn().mockResolvedValue({ state: null }),
      getDocumentOcrPreview: vi.fn().mockResolvedValue({ preview: null }),
      openDocument
    } as unknown as typeof window.api

    render(<DocumentsPanel />)
    const card = await screen.findByText('notes.docx')
    fireEvent.click(card)

    const openBtn = await screen.findByRole('button', { name: /Open document/i })
    fireEvent.click(openBtn)

    await waitFor(() => expect(openDocument).toHaveBeenCalledWith({ fileLocationId: 7 }))
    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent(/app picker/i)
    expect(notice).not.toHaveClass('notice-error')

    const closeBtn = screen.getByRole('button', { name: /Close/i })
    fireEvent.click(closeBtn)
    await waitFor(() => expect(screen.queryByText(noticeMsg)).not.toBeInTheDocument())
  })
})
