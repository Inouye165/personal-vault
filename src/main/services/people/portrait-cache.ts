import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import type { CatalogDatabase } from '../catalog/database'
import { resolveReadableFileLocation } from '../backup/recovered-file-resolver'
import { readAndVerifySourceFile } from '../thumbnails/decoder'
import { openSharpFromImageBuffer } from '../thumbnails/heic-decoder'
import type { NormalizedBbox } from './types'

export interface PortraitCacheOptions {
  readonly cacheDir: string
  readonly catalog: CatalogDatabase
  readonly assertPathAllowed?: (targetPath: string, purpose: string) => string
}

export interface PortraitCropResult {
  readonly status: 'ok' | 'unsupported' | 'unavailable' | 'error'
  readonly dataUrl: string | null
  readonly error?: string
}

function isValidWebpBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  )
}

export class PortraitCropService {
  private readonly cacheDir: string
  private readonly catalog: CatalogDatabase
  private readonly assertPathAllowed?: (targetPath: string, purpose: string) => string

  public constructor(options: PortraitCacheOptions) {
    this.cacheDir = options.cacheDir
    this.catalog = options.catalog
    this.assertPathAllowed = options.assertPathAllowed
  }

  private getCacheKey(
    fileLocationId: number,
    bbox: NormalizedBbox,
    sizePx: number,
    contentRevision: string
  ): string {
    const raw = `v2:${fileLocationId}:${contentRevision}:${bbox.x.toFixed(4)}:${bbox.y.toFixed(4)}:${bbox.w.toFixed(4)}:${bbox.h.toFixed(4)}:${sizePx}`
    return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32)
  }

  public async getPortraitDataUrl(params: {
    readonly fileLocationId: number
    readonly bbox: NormalizedBbox
    readonly sizePx?: number
  }): Promise<PortraitCropResult> {
    const sizePx = Math.min(512, Math.max(64, Math.round(params.sizePx ?? 240)))
    const safeCacheDir = this.assertPathAllowed
      ? this.assertPathAllowed(this.cacheDir, 'portrait cache directory')
      : this.cacheDir
    mkdirSync(safeCacheDir, { recursive: true })

    const fileRecord = this.catalog.getFileLocationById(params.fileLocationId)
    if (!fileRecord) {
      return { status: 'unavailable', dataUrl: null, error: 'Photograph record not found' }
    }

    const readable = resolveReadableFileLocation(this.catalog, params.fileLocationId, {
      verifyPayloadHash: false,
      preferVaultCopy: true,
      allowVaultCopyFallbackForUnavailableSource: true
    })
    if (!readable.ok) {
      return { status: 'unavailable', dataUrl: null, error: readable.errorMessage }
    }

    if (this.assertPathAllowed) {
      this.assertPathAllowed(readable.filePath, 'portrait source image')
    }

    const contentRevision = `${readable.expectedByteSize}:${readable.expectedMtimeMs ?? 'n'}:${readable.expectedSha256 ?? 'n'}`
    const cacheFile = join(
      safeCacheDir,
      `${this.getCacheKey(params.fileLocationId, params.bbox, sizePx, contentRevision)}.webp`
    )
    if (this.assertPathAllowed) {
      this.assertPathAllowed(cacheFile, 'portrait cache file')
    }
    if (existsSync(cacheFile)) {
      try {
        const buf = readFileSync(cacheFile)
        if (isValidWebpBuffer(buf)) {
          return {
            status: 'ok',
            dataUrl: `data:image/webp;base64,${buf.toString('base64')}`
          }
        }
      } catch {
        // Fall through to regenerate
      }
    }

    const readRes = await readAndVerifySourceFile({
      sourcePath: readable.filePath,
      expectedByteSize: readable.expectedByteSize,
      expectedMtimeMs: readable.expectedMtimeMs,
      expectedSha256: readable.expectedSha256,
      approvedRoots: readable.approvedRoots
    })
    if (readRes.status === 'unsupported') {
      return { status: 'unsupported', dataUrl: null, error: readRes.reason }
    }
    if (readRes.status === 'error') {
      return { status: 'error', dataUrl: null, error: readRes.message }
    }

    try {
      const opened = await openSharpFromImageBuffer(readRes.fileBuffer, 100_000_000, {
        lenient: true
      })
      const { data: rawRgb, info } = await opened.image
        .toColorspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })

      const imgW = info.width
      const imgH = info.height
      if (imgW < 2 || imgH < 2 || info.channels !== 3) {
        return {
          status: 'error',
          dataUrl: null,
          error: 'Image dimensions or channels cannot be cropped'
        }
      }

      // Add modest 15% framing padding around the subject box, safely bounded inside image
      const padX = params.bbox.w * 0.15
      const padY = params.bbox.h * 0.15
      const rawLeft = Math.max(0, Math.floor((params.bbox.x - padX) * imgW))
      const rawTop = Math.max(0, Math.floor((params.bbox.y - padY) * imgH))
      const rawRight = Math.min(imgW, Math.ceil((params.bbox.x + params.bbox.w + padX) * imgW))
      const rawBottom = Math.min(imgH, Math.ceil((params.bbox.y + params.bbox.h + padY) * imgH))

      const cropW = Math.min(imgW, Math.max(2, rawRight - rawLeft))
      const cropH = Math.min(imgH, Math.max(2, rawBottom - rawTop))
      const left = Math.min(rawLeft, imgW - cropW)
      const top = Math.min(rawTop, imgH - cropH)

      const webpBuf = await sharp(rawRgb, {
        raw: { width: imgW, height: imgH, channels: 3 }
      })
        .extract({ left, top, width: cropW, height: cropH })
        .resize(sizePx, sizePx, { fit: 'cover', position: 'centre' })
        .webp({ quality: 84 })
        .toBuffer()

      try {
        const tmpFile = `${cacheFile}.${randomUUID()}.tmp`
        writeFileSync(tmpFile, webpBuf)
        renameSync(tmpFile, cacheFile)
      } catch {
        // Non-fatal cache write error
      }

      return {
        status: 'ok',
        dataUrl: `data:image/webp;base64,${webpBuf.toString('base64')}`
      }
    } catch (err) {
      return {
        status: 'error',
        dataUrl: null,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}
