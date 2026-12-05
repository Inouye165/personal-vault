import { decodeTextBuffer } from './extractor'
import { resolveOcrRuntimeAssets } from './ocr/assets'

const MAX_WIDTH = 240
const MAX_HEIGHT = 312

/** Renders page 1 of a PDF buffer into a bounded PNG data URL. */
export async function renderPdfCover(bytes: Buffer): Promise<string> {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl: resolveOcrRuntimeAssets().pdfjsStandardFontDataUrl,
    disableFontFace: true,
    useSystemFonts: false,
    disableStream: true,
    disableAutoFetch: true,
    useWorkerFetch: false,
    maxImageSize: 8_000_000,
    verbosity: 0
  })
  try {
    const pdf = await task.promise
    const page = await pdf.getPage(1)
    try {
      const original = page.getViewport({ scale: 1 })
      if (
        !Number.isFinite(original.width) ||
        !Number.isFinite(original.height) ||
        original.width <= 0 ||
        original.height <= 0
      ) {
        throw new Error('Invalid PDF page dimensions')
      }
      const scale = Math.min(MAX_WIDTH / original.width, MAX_HEIGHT / original.height)
      if (!Number.isFinite(scale) || scale <= 0) {
        throw new Error('Invalid PDF cover scale')
      }
      const viewport = page.getViewport({ scale })
      const canvas = createCanvas(
        Math.max(1, Math.floor(viewport.width)),
        Math.max(1, Math.floor(viewport.height))
      )
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: canvas.getContext('2d') as unknown as CanvasRenderingContext2D,
        viewport
      }).promise
      return `data:image/png;base64,${canvas.toBuffer('image/png').toString('base64')}`
    } finally {
      page.cleanup()
    }
  } finally {
    await task.destroy()
  }
}

/** Decodes a bounded plain-text buffer (UTF-8, UTF-16, or Windows-1252) into a short excerpt. */
export function readTextCover(bytes: Buffer): string | null {
  const decoded = decodeTextBuffer(bytes)
  if (!decoded.ok || decoded.text.includes('\0')) return null
  return decoded.text.trim().slice(0, 220) || null
}
