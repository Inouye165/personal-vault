import { unzipSync } from 'fflate'
import { decodeTextBuffer } from './extractor'
import { resolveOcrRuntimeAssets } from './ocr/assets'

const MAX_WIDTH = 240
const MAX_HEIGHT = 312
const MAX_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** Uses a bounded raster image already stored inside a Word document. */
export async function renderDocxPicture(bytes: Buffer): Promise<string | null> {
  let mediaName: string | undefined
  let thumbnailName: string | undefined
  let entryCount = 0
  const pictures = unzipSync(bytes, {
    filter: ({ name, originalSize }) => {
      if (++entryCount > 2048) throw new Error('Too many DOCX entries')
      if (originalSize <= 0 || originalSize > MAX_EMBEDDED_IMAGE_BYTES) return false
      if (!thumbnailName && /^docProps\/thumbnail\.(png|jpe?g)$/i.test(name)) {
        thumbnailName = name
        return true
      }
      if (!mediaName && /^word\/media\/[^/\\]+\.(png|jpe?g)$/i.test(name)) {
        mediaName = name
        return true
      }
      return false
    }
  })

  for (const name of [thumbnailName, mediaName]) {
    const picture = name ? pictures[name] : undefined
    if (!picture) continue
    const input = Buffer.from(picture.buffer, picture.byteOffset, picture.byteLength)
    const isJpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff
    if (!input.subarray(0, 8).equals(PNG_SIGNATURE) && !isJpeg) continue
    try {
      const { default: sharp } = await import('sharp')
      const output = await sharp(input, { limitInputPixels: 16_000_000 })
        .rotate()
        .resize(MAX_WIDTH, MAX_HEIGHT, { fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .png()
        .toBuffer()
      return `data:image/png;base64,${output.toString('base64')}`
    } catch {
      // An unusable stored cover can still have a usable embedded picture.
    }
  }
  return null
}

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
