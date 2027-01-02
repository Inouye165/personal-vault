import { posix } from 'node:path'
import { XMLParser } from 'fast-xml-parser'
import { Unzip, UnzipInflate } from 'fflate'
import { decodeTextBuffer } from './extractor'
import { resolveOcrRuntimeAssets } from './ocr/assets'

const MAX_WIDTH = 240
const MAX_HEIGHT = 312
const MAX_DOCX_ENTRIES = 2048
const MAX_DOCX_XML_BYTES = 2 * 1024 * 1024
const MAX_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_DOCX_PREVIEW_DECOMPRESSED_BYTES = 16 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const DOCX_BODY = 'word/document.xml'
const DOCX_RELATIONSHIPS = 'word/_rels/document.xml.rels'
const DOCX_THUMBNAIL = /^docProps\/thumbnail\.(png|jpe?g)$/i
const DOCX_RASTER_MEDIA = /^word\/media\/[^/\\]+\.(png|jpe?g)$/i

type OrderedXmlElement = Record<string, unknown> & { ':@'?: Record<string, string> }

function readDocxCoverReference(xml: Uint8Array): string | undefined {
  const source = Buffer.from(xml).toString('utf8')
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(source)) return undefined
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '',
    processEntities: false
  })
  const document = (parser.parse(source) as OrderedXmlElement[]).find(
    (node) => 'w:document' in node
  )
  const children = document?.['w:document'] as OrderedXmlElement[] | undefined
  const body = children?.find((node) => 'w:body' in node)?.['w:body']
  if (!Array.isArray(body)) return undefined

  const pending: OrderedXmlElement[] = [...body].reverse()
  // A DOCX can omit pagination hints. In that case only use a picture in the opening content.
  let textParagraphs = 0
  let sawText = false
  while (pending.length > 0) {
    const element = pending.pop()!
    const attrs = element[':@']
    if (
      'w:lastRenderedPageBreak' in element ||
      ('w:br' in element && attrs?.['w:type'] === 'page') ||
      ('w:pageBreakBefore' in element && !['0', 'false', 'off'].includes(attrs?.['w:val'] ?? ''))
    ) {
      return undefined
    }
    if ('w:p' in element) {
      if (sawText && ++textParagraphs >= 3) return undefined
      sawText = false
    }
    if ('w:t' in element) sawText = true
    if ('a:blip' in element && attrs?.['r:embed']) return attrs['r:embed']
    for (const value of Object.values(element)) {
      if (!Array.isArray(value)) continue
      for (let i = value.length - 1; i >= 0; i--) pending.push(value[i])
    }
  }
  return undefined
}

function resolveDocxPicture(xml: Uint8Array, id: string): string | undefined {
  const source = Buffer.from(xml).toString('utf8')
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(source)) return undefined
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    processEntities: false,
    isArray: (tag) => tag === 'Relationship'
  })
  const relations = parser.parse(source).Relationships?.Relationship as
    Array<{ Id?: string; Type?: string; Target?: string; TargetMode?: string }> | undefined
  const target = relations?.find(
    (rel) =>
      rel.Id === id &&
      rel.Type?.endsWith('/image') &&
      (!rel.TargetMode || rel.TargetMode === 'Internal')
  )?.Target
  if (!target || !/^(?:\/word\/)?media\/[^/\\]+$/i.test(target)) return undefined
  const path = target.startsWith('/') ? target.slice(1) : posix.join('word', target)
  return DOCX_RASTER_MEDIA.test(path) ? path : undefined
}

class DocxPreviewLimitError extends Error {}

function extractBoundedDocxEntries(
  bytes: Buffer,
  selectLimit: (entryName: string, state: { thumbnailName: string | undefined }) => number
): Record<string, Uint8Array> {
  const entries: Record<string, Uint8Array> = {}
  const state = { thumbnailName: undefined as string | undefined }
  let entryCount = 0
  let totalDecompressed = 0

  const unzip = new Unzip((file) => {
    entryCount += 1
    if (entryCount > MAX_DOCX_ENTRIES) {
      throw new DocxPreviewLimitError('Too many DOCX entries')
    }
    const maxEntryBytes = selectLimit(file.name, state)
    if (maxEntryBytes <= 0) {
      return
    }
    const chunks: Uint8Array[] = []
    let entryBytes = 0
    file.ondata = (err, chunk, final) => {
      if (err) throw err
      if (chunk) {
        entryBytes += chunk.length
        totalDecompressed += chunk.length
        if (entryBytes > maxEntryBytes) {
          throw new DocxPreviewLimitError(`DOCX preview entry "${file.name}" exceeded byte cap`)
        }
        if (totalDecompressed > MAX_TOTAL_DOCX_PREVIEW_DECOMPRESSED_BYTES) {
          throw new DocxPreviewLimitError('DOCX preview decompressed total exceeded byte cap')
        }
        chunks.push(chunk)
      }
      if (final) {
        const merged = new Uint8Array(entryBytes)
        let offset = 0
        for (const c of chunks) {
          merged.set(c, offset)
          offset += c.length
        }
        entries[file.name] = merged
      }
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  const PUSH_CHUNK_BYTES = 32 * 1024
  const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let offset = 0; offset < view.length; offset += PUSH_CHUNK_BYTES) {
    const end = Math.min(offset + PUSH_CHUNK_BYTES, view.length)
    unzip.push(view.subarray(offset, end), end === view.length)
  }
  return entries
}

/** Prefers a saved cover, then a picture referenced near the start of the Word document. */
export async function renderDocxPicture(bytes: Buffer): Promise<string | null> {
  let thumbnailName: string | undefined
  let pictures: Record<string, Uint8Array>
  try {
    pictures = extractBoundedDocxEntries(bytes, (name, state) => {
      if (!state.thumbnailName && DOCX_THUMBNAIL.test(name)) {
        state.thumbnailName = name
        thumbnailName = name
        return MAX_EMBEDDED_IMAGE_BYTES
      }
      if (name === DOCX_BODY || name === DOCX_RELATIONSHIPS) {
        return MAX_DOCX_XML_BYTES
      }
      return 0
    })
  } catch {
    return null
  }

  const render = async (picture: Uint8Array): Promise<string | null> => {
    const input = Buffer.from(picture.buffer, picture.byteOffset, picture.byteLength)
    const isJpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff
    if (!input.subarray(0, 8).equals(PNG_SIGNATURE) && !isJpeg) return null
    try {
      const { default: sharp } = await import('sharp')
      sharp.cache(false)
      sharp.concurrency(1)
      const output = await sharp(input, { limitInputPixels: 16_000_000 })
        .rotate()
        .resize(MAX_WIDTH, MAX_HEIGHT, { fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .png()
        .toBuffer()
      return `data:image/png;base64,${output.toString('base64')}`
    } catch {
      return null
    }
  }

  const cover =
    thumbnailName && pictures[thumbnailName] ? await render(pictures[thumbnailName]!) : null
  if (cover || !pictures[DOCX_BODY] || !pictures[DOCX_RELATIONSHIPS]) return cover
  const id = readDocxCoverReference(pictures[DOCX_BODY])
  const mediaName = id && resolveDocxPicture(pictures[DOCX_RELATIONSHIPS], id)
  if (!mediaName) return null
  let media: Uint8Array | undefined
  try {
    media = extractBoundedDocxEntries(bytes, (name) =>
      name === mediaName ? MAX_EMBEDDED_IMAGE_BYTES : 0
    )[mediaName]
  } catch {
    return null
  }
  return media ? render(media) : null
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
    isEvalSupported: false,
    maxImageSize: 8_000_000,
    verbosity: 0
  } as Parameters<typeof getDocument>[0])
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
