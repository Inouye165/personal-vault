/**
 * Personal Vault — Bounded Document Embedded-Image Extractor (Phase D1)
 *
 * Extracts visual candidates strictly read-only for local CLIP visual indexing:
 * - DOCX: streams `word/media/*` image entries via `fflate` with strict byte,
 *   entry-count, and zip-bomb total-size limits.
 * - PDF: renders pages via `pdfjs-dist` + `@napi-rs/canvas` capped to
 *   `maxPages` and `maxLongEdgePx`.
 *
 * Original documents are never modified.
 */

import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname } from 'node:path'
import { Unzip, UnzipInflate } from 'fflate'

export interface DocumentVisualExtractionLimits {
  readonly maxImages: number
  readonly maxPages: number
  readonly maxSingleImageBytes: number
  readonly maxTotalExtractedBytes: number
  readonly maxLongEdgePx: number
}

export const DEFAULT_DOC_VISUAL_LIMITS: DocumentVisualExtractionLimits = {
  maxImages: 20,
  maxPages: 10,
  maxSingleImageBytes: 15 * 1024 * 1024,
  maxTotalExtractedBytes: 40 * 1024 * 1024,
  maxLongEdgePx: 1024
}

export interface ExtractedDocumentVisual {
  readonly sourceKind: 'docx_image' | 'pdf_page'
  readonly pageNumber: number | null
  readonly imageRef: string
  readonly bytes: Buffer
  readonly mimeType: string
}

export interface DocumentVisualExtractionResult {
  readonly visuals: readonly ExtractedDocumentVisual[]
  readonly truncated: boolean
  readonly skippedCount: number
  readonly reason: string | null
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
}

export function extractImagesFromDocxBuffer(
  docxBytes: Uint8Array,
  limits: Partial<DocumentVisualExtractionLimits> = {}
): DocumentVisualExtractionResult {
  const maxImages = limits.maxImages ?? DEFAULT_DOC_VISUAL_LIMITS.maxImages
  const maxSingle = limits.maxSingleImageBytes ?? DEFAULT_DOC_VISUAL_LIMITS.maxSingleImageBytes
  const maxTotal = limits.maxTotalExtractedBytes ?? DEFAULT_DOC_VISUAL_LIMITS.maxTotalExtractedBytes

  const visuals: ExtractedDocumentVisual[] = []
  let totalBytes = 0
  let truncated = false
  let skippedCount = 0

  const unzip = new Unzip()
  unzip.register(UnzipInflate)

  unzip.onfile = (file) => {
    const norm = file.name.replace(/\\/g, '/')
    if (!norm.startsWith('word/media/')) return
    const ext = extname(norm).toLowerCase()
    const mimeType = IMAGE_MIME_BY_EXT[ext]
    if (!mimeType) {
      skippedCount += 1
      return
    }
    if (visuals.length >= maxImages) {
      truncated = true
      return
    }
    const chunks: Uint8Array[] = []
    let fileBytes = 0
    let aborted = false
    file.ondata = (err, data, final) => {
      if (aborted) return
      if (err) {
        aborted = true
        skippedCount += 1
        return
      }
      if (data && data.length > 0) {
        fileBytes += data.length
        if (fileBytes > maxSingle || totalBytes + fileBytes > maxTotal) {
          aborted = true
          truncated = true
          return
        }
        chunks.push(data)
      }
      if (final) {
        const merged = Buffer.concat(
          chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
        )
        if (merged.length > 0) {
          totalBytes += merged.length
          visuals.push({
            sourceKind: 'docx_image',
            pageNumber: null,
            imageRef: norm,
            bytes: merged,
            mimeType
          })
        }
      }
    }
    file.start()
  }

  try {
    unzip.push(docxBytes, true)
  } catch (err) {
    return {
      visuals,
      truncated,
      skippedCount,
      reason: err instanceof Error ? err.message : 'invalid_docx_archive'
    }
  }

  return {
    visuals,
    truncated,
    skippedCount,
    reason: truncated ? 'limit_reached' : null
  }
}

export const MAX_DOC_VISUAL_INPUT_BYTES = 100 * 1024 * 1024

export async function extractVisualsFromDocumentFile(
  filePath: string,
  limits: Partial<DocumentVisualExtractionLimits> = {}
): Promise<DocumentVisualExtractionResult> {
  const fileStat = await stat(filePath)
  if (!fileStat.isFile() || fileStat.size > MAX_DOC_VISUAL_INPUT_BYTES) {
    return {
      visuals: [],
      truncated: fileStat.size > MAX_DOC_VISUAL_INPUT_BYTES,
      skippedCount: 1,
      reason: 'file_too_large'
    }
  }
  const ext = extname(filePath).toLowerCase()
  if (ext === '.docx') {
    const raw = await readFile(filePath)
    return extractImagesFromDocxBuffer(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      limits
    )
  }
  if (ext === '.pdf') {
    const maxPages = limits.maxPages ?? DEFAULT_DOC_VISUAL_LIMITS.maxPages
    const maxLongEdge = limits.maxLongEdgePx ?? DEFAULT_DOC_VISUAL_LIMITS.maxLongEdgePx
    const require = createRequire(import.meta.url)
    const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs') as {
      getDocument: (params: {
        data: Uint8Array
        disableFontFace?: boolean
        verbosity?: number
      }) => {
        promise: Promise<{
          numPages: number
          getPage: (n: number) => Promise<{
            getViewport: (opts: { scale: number }) => { width: number; height: number }
            render: (opts: { canvasContext: unknown; viewport: unknown }) => {
              promise: Promise<void>
            }
            cleanup: () => void
          }>
          destroy: () => Promise<void>
        }>
      }
    }
    const canvasMod = require('@napi-rs/canvas') as {
      createCanvas: (
        w: number,
        h: number
      ) => {
        getContext: (type: '2d') => unknown
        toBuffer: (mime: 'image/png') => Buffer
      }
    }
    const raw = await readFile(filePath)
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      disableFontFace: true,
      verbosity: 0
    }) as {
      promise: Promise<{
        numPages: number
        getPage: (n: number) => Promise<{
          getViewport: (opts: { scale: number }) => { width: number; height: number }
          render: (opts: { canvasContext: unknown; viewport: unknown }) => {
            promise: Promise<void>
          }
          cleanup: () => void
        }>
        destroy?: () => Promise<void>
      }>
      destroy?: () => Promise<void>
    }
    const doc = await loadingTask.promise
    const visuals: ExtractedDocumentVisual[] = []
    const pageCount = Math.min(doc.numPages, maxPages)
    const truncated = doc.numPages > maxPages
    try {
      for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
        const page = await doc.getPage(pageNum)
        try {
          const base = page.getViewport({ scale: 1 })
          const longEdge = Math.max(base.width, base.height, 1)
          const scale = Math.min(2, maxLongEdge / longEdge)
          const viewport = page.getViewport({ scale })
          const canvas = canvasMod.createCanvas(
            Math.max(1, Math.round(viewport.width)),
            Math.max(1, Math.round(viewport.height))
          )
          await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
          visuals.push({
            sourceKind: 'pdf_page',
            pageNumber: pageNum,
            imageRef: `page:${pageNum}`,
            bytes: canvas.toBuffer('image/png'),
            mimeType: 'image/png'
          })
        } finally {
          page.cleanup()
        }
      }
    } finally {
      if (typeof doc.destroy === 'function') {
        await doc.destroy()
      } else if (typeof loadingTask.destroy === 'function') {
        await loadingTask.destroy()
      }
    }
    return {
      visuals,
      truncated,
      skippedCount: 0,
      reason: truncated ? 'limit_reached' : null
    }
  }
  return {
    visuals: [],
    truncated: false,
    skippedCount: 0,
    reason: 'unsupported_format'
  }
}
