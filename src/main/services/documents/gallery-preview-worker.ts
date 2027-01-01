/**
 * Dedicated worker thread for rendering PDF covers and extracting excerpts off the
 * Electron main process. Never echoes document contents in error responses.
 */

import { parentPort } from 'node:worker_threads'
import { STRUCTURED_TEXT_TILE_EXTENSIONS } from '../../../shared/types/document-tile-formats'
import { extractDocumentFromBuffer } from './extractor'
import { renderDocxPicture, renderPdfCover } from './gallery-preview'

export type GalleryPreviewWorkerRequestMessage =
  | {
      readonly id: number
      readonly type: 'shutdown'
      readonly bytes?: Uint8Array
    }
  | ({
      readonly id: number
      readonly bytes: Uint8Array
    } & (
      | { readonly type: 'render_pdf' }
      | { readonly type: 'extract_text'; readonly extension: string }
    ))

export type GalleryPreviewWorkerResponseMessage =
  | {
      readonly id: number
      readonly ok: true
      readonly image?: string | null
      readonly text?: string | null
    }
  | {
      readonly id: number
      readonly ok: false
      readonly errorCode: string
      readonly errorMessage: string
    }

if (parentPort) {
  parentPort.on('message', async (rawMsg: unknown) => {
    const msg = rawMsg as Partial<GalleryPreviewWorkerRequestMessage> | null
    if (msg?.type === 'shutdown') {
      parentPort?.close()
      return
    }
    const extension = msg?.type === 'extract_text' ? msg.extension : undefined
    if (
      !msg ||
      typeof msg.id !== 'number' ||
      (msg.type !== 'render_pdf' &&
        (msg.type !== 'extract_text' ||
          !extension ||
          !STRUCTURED_TEXT_TILE_EXTENSIONS.has(extension)))
    ) {
      if (msg && typeof msg.id === 'number') {
        parentPort?.postMessage({
          id: msg.id,
          ok: false,
          errorCode: 'INVALID_REQUEST',
          errorMessage: 'Unsupported worker request'
        } satisfies GalleryPreviewWorkerResponseMessage)
      }
      return
    }

    if (!(msg.bytes instanceof Uint8Array)) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        errorCode: 'INVALID_REQUEST',
        errorMessage: 'Expected Uint8Array document payload'
      } satisfies GalleryPreviewWorkerResponseMessage)
      return
    }

    try {
      const buf = Buffer.from(msg.bytes.buffer, msg.bytes.byteOffset, msg.bytes.byteLength)
      const result = extension
        ? await extractDocumentFromBuffer(buf, extension, { maxExtractedChars: 220 })
        : null
      const text = result?.text?.trim() || null
      const image = !extension
        ? await renderPdfCover(buf)
        : extension === '.docx' && (Boolean(text) || result?.status === 'no_text_ocr_required')
          ? await renderDocxPicture(buf).catch(() => null)
          : null
      parentPort?.postMessage({
        id: msg.id,
        ok: true,
        image,
        text
      } satisfies GalleryPreviewWorkerResponseMessage)
    } catch {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        errorCode: 'PREVIEW_FAILED',
        errorMessage: 'Document preview failed'
      } satisfies GalleryPreviewWorkerResponseMessage)
    }
  })
}
