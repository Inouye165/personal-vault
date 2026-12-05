/**
 * Dedicated worker thread for rendering first-page PDF gallery covers off the
 * Electron main process. Never echoes document contents in error responses.
 */

import { parentPort } from 'node:worker_threads'
import { renderPdfCover } from './gallery-preview'

export interface GalleryPreviewWorkerRequestMessage {
  readonly id: number
  readonly type: 'render_pdf'
  readonly bytes: Uint8Array
}

export type GalleryPreviewWorkerResponseMessage =
  | {
      readonly id: number
      readonly ok: true
      readonly image: string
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
    if (!msg || typeof msg.id !== 'number' || msg.type !== 'render_pdf') {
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
        errorMessage: 'Expected Uint8Array PDF payload'
      } satisfies GalleryPreviewWorkerResponseMessage)
      return
    }

    try {
      const buf = Buffer.from(msg.bytes.buffer, msg.bytes.byteOffset, msg.bytes.byteLength)
      const image = await renderPdfCover(buf)
      parentPort?.postMessage({
        id: msg.id,
        ok: true,
        image
      } satisfies GalleryPreviewWorkerResponseMessage)
    } catch {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        errorCode: 'PDF_RENDER_FAILED',
        errorMessage: 'PDF cover render failed'
      } satisfies GalleryPreviewWorkerResponseMessage)
    }
  })
}
