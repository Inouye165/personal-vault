import { resolveOcrRuntimeAssets } from './ocr/assets'

const MAX_WIDTH = 240
const MAX_HEIGHT = 312

export async function renderPdfCover(bytes: Buffer): Promise<string> {
  const { createCanvas } = await import('@napi-rs/canvas')
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl: resolveOcrRuntimeAssets().pdfjsStandardFontDataUrl,
    disableFontFace: true,
    useSystemFonts: false,
    disableAutoFetch: true,
    maxImageSize: 8_000_000,
    verbosity: 0
  })
  try {
    const pdf = await task.promise
    const page = await pdf.getPage(1)
    const original = page.getViewport({ scale: 1 })
    const scale = Math.min(MAX_WIDTH / original.width, MAX_HEIGHT / original.height)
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
    await task.destroy()
  }
}

export function readTextCover(bytes: Buffer): string | null {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8'
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  if (text.includes('\0')) return null
  return text.trim().slice(0, 220) || null
}
