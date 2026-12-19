// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  attachAutoDocumentProcessingScheduler,
  AutoDocumentProcessingScheduler
} from '../../src/main/services/documents/auto-document-scheduler'
import type { DocumentExtractionProgressDto as DocumentExtractionProgress } from '../../src/shared/validation/ipc-schemas'
import type { DocumentOcrProgress } from '../../src/main/services/documents/ocr/coordinator'
import type { DocumentSemanticProgress } from '../../src/main/services/documents/semantic/coordinator'

function createEmitter<T>() {
  const listeners = new Set<(v: T) => void>()
  return {
    onProgress: (l: (v: T) => void) => {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    },
    emit: (v: T) => {
      for (const l of listeners) l(v)
    }
  }
}

describe('AutoDocumentProcessingScheduler', () => {
  it('stays inactive when document search model is not ready', async () => {
    const extStart = vi.fn()
    const ocrStart = vi.fn()
    const semStart = vi.fn()
    const scheduler = new AutoDocumentProcessingScheduler({
      extractionCoordinator: {
        startExtraction: extStart,
        onProgress: () => () => {}
      },
      ocrCoordinator: {
        startOcr: ocrStart,
        getProgress: () => ({ status: 'idle' }) as unknown as DocumentOcrProgress,
        onProgress: () => () => {}
      },
      ocrModelManager: { getStatus: () => ({ state: 'missing' }) },
      semanticCoordinator: {
        startIndexing: semStart,
        getProgress: () => ({ status: 'idle' }) as unknown as DocumentSemanticProgress,
        onProgress: () => () => {}
      },
      semanticModelManager: { getStatus: () => ({ state: 'missing' }) },
      isCatalogClosed: () => false
    })

    scheduler.handleScanProgress({ jobId: 1, status: 'completed' })
    await Promise.resolve()
    expect(extStart).not.toHaveBeenCalled()
    expect(ocrStart).not.toHaveBeenCalled()
    expect(semStart).not.toHaveBeenCalled()
  })

  it('runs extract -> semantic index automatically on scan complete and skips OCR when OCR model is not ready', async () => {
    const callOrder: string[] = []
    const extEmitter = createEmitter<DocumentExtractionProgress>()
    const ocrEmitter = createEmitter<DocumentOcrProgress>()
    const semEmitter = createEmitter<DocumentSemanticProgress>()
    const scanEmitter = createEmitter<{ jobId: number; status: string }>()

    const ocrStart = vi.fn(async () => {
      callOrder.push('ocr')
      return { status: 'completed' } as unknown as DocumentOcrProgress
    })

    const { dispose } = attachAutoDocumentProcessingScheduler({
      scanCoordinator: { onProgress: scanEmitter.onProgress },
      extractionCoordinator: {
        startExtraction: vi.fn(async () => {
          callOrder.push('extract')
          return { status: 'completed' } as unknown as DocumentExtractionProgress
        }),
        onProgress: extEmitter.onProgress
      },
      ocrCoordinator: {
        startOcr: ocrStart,
        getProgress: () => ({ status: 'idle' }) as unknown as DocumentOcrProgress,
        onProgress: ocrEmitter.onProgress
      },
      ocrModelManager: { getStatus: () => ({ state: 'missing' }) },
      semanticCoordinator: {
        startIndexing: vi.fn(async () => {
          callOrder.push('index')
          return null
        }),
        getProgress: () => ({ status: 'completed' }) as unknown as DocumentSemanticProgress,
        onProgress: semEmitter.onProgress
      },
      semanticModelManager: { getStatus: () => ({ state: 'ready' }) },
      isCatalogClosed: () => false
    })

    scanEmitter.emit({ jobId: 10, status: 'completed' })
    await new Promise((r) => setTimeout(r, 20))
    expect(callOrder).toEqual(['extract', 'index'])
    expect(ocrStart).not.toHaveBeenCalled()
    dispose()
  })

  it('includes OCR between extraction and indexing when OCR model is ready', async () => {
    const callOrder: string[] = []
    const scheduler = new AutoDocumentProcessingScheduler({
      extractionCoordinator: {
        startExtraction: vi.fn(async () => {
          callOrder.push('extract')
          return { status: 'completed' } as unknown as DocumentExtractionProgress
        }),
        onProgress: () => () => {}
      },
      ocrCoordinator: {
        startOcr: vi.fn(async () => {
          callOrder.push('ocr')
          return { status: 'completed' } as unknown as DocumentOcrProgress
        }),
        getProgress: () => ({ status: 'idle' }) as unknown as DocumentOcrProgress,
        onProgress: () => () => {}
      },
      ocrModelManager: { getStatus: () => ({ state: 'ready' }) },
      semanticCoordinator: {
        startIndexing: vi.fn(async () => {
          callOrder.push('index')
          return null
        }),
        getProgress: () => ({ status: 'completed' }) as unknown as DocumentSemanticProgress,
        onProgress: () => () => {}
      },
      semanticModelManager: { getStatus: () => ({ state: 'ready' }) },
      isCatalogClosed: () => false
    })

    await scheduler.triggerPipeline('scan_completed')
    expect(callOrder).toEqual(['extract', 'ocr', 'index'])
  })
})
