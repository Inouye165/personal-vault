// @vitest-environment node

import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  readTextCover,
  renderDocxPicture,
  renderPdfCover
} from '../../src/main/services/documents/gallery-preview'
import { DocumentGalleryPreviewCoordinator } from '../../src/main/services/documents/gallery-preview-coordinator'
import { openCatalogedDocument } from '../../src/main/services/documents/open-document'
import { normalizePathForComparison } from '../../src/main/services/hashing/path-security'
import { DEFAULT_SOURCE_READER_FS_DEPS } from '../../src/main/services/documents/source-reader'
import { buildSyntheticPdfBuffer } from '../helpers/ocr-synthetic-fixtures'

const tempDirs: string[] = []
const coordinatorsToClose: DocumentGalleryPreviewCoordinator[] = []
const dbsToClose: CatalogDatabase[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function buildEncryptedPdf(): Buffer {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n',
    '3 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <0000000000000000000000000000000000000000000000000000000000000000> /U <0000000000000000000000000000000000000000000000000000000000000000> /P -4 >>\nendobj\n'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 3 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function addDocumentFixture(
  db: CatalogDatabase,
  sourceRoot: string,
  filePath: string,
  fileName: string,
  ext: string,
  content: Buffer,
  options?: { hash?: string; mtimeMsOverride?: number }
): number {
  writeFileSync(filePath, content)
  const st = statSync(filePath)
  const mtimeMs = options?.mtimeMsOverride ?? st.mtimeMs
  db.persistDiscoveryBatch(sourceRoot, [
    {
      originalPath: filePath,
      fileName,
      extension: ext,
      category: 'document',
      byteSize: content.byteLength,
      birthtimeMs: st.birthtimeMs,
      mtimeMs,
      discoveredAtMs: Date.now()
    }
  ])
  const rec = db.getFileLocationByPath(filePath)!
  if (options?.hash) {
    db.recordHashObservation({
      originalPath: filePath,
      sha256: options.hash,
      observedByteSize: content.byteLength,
      observedMtimeMs: mtimeMs,
      hashedAtMs: Date.now()
    })
  }
  return rec.id
}

afterEach(async () => {
  while (coordinatorsToClose.length > 0) {
    await coordinatorsToClose.pop()!.shutdown()
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close()
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('document gallery covers', () => {
  it.each(['.txt', '.pdf', '.docx', '.doc', '.xlsx'])(
    'opens a cataloged %s document independently of preview support',
    async (extension) => {
      const dir = makeTempDir('pv-open-document-')
      const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
      dbsToClose.push(db)
      db.registerSource(dir)
      const file = `original${extension}`
      const path = join(dir, file)
      const bytes = Buffer.from('Native app launch test')
      const id = addDocumentFixture(db, dir, path, file, extension, bytes)
      const openPath = vi.fn().mockResolvedValue('')
      const openPdf = vi.fn().mockResolvedValue(null)
      expect(
        await openCatalogedDocument(db, id, openPath, openPdf, {
          hasAssociatedApp: async () => true
        })
      ).toEqual({ error: null })
      const usesDraw = extension === '.pdf' && process.platform === 'win32'
      const launch = usesDraw ? openPdf : openPath
      expect(usesDraw ? openPath : openPdf).not.toHaveBeenCalled()
      expect(launch).toHaveBeenCalledTimes(1)
      expect(normalizePathForComparison(launch.mock.calls[0]![0])).toBe(
        normalizePathForComparison(path)
      )
      expect(readFileSync(path)).toEqual(bytes)
      if (usesDraw) {
        const missingDraw = vi.fn().mockResolvedValue('LibreOffice Draw is unavailable.')
        expect(await openCatalogedDocument(db, id, openPath, missingDraw)).toEqual({
          error: 'LibreOffice Draw is unavailable.'
        })
        expect(openPath).not.toHaveBeenCalled()
      }
      rmSync(path)
      expect((await openCatalogedDocument(db, id, openPath, openPdf)).error).toMatch(/unavailable/)
      expect(launch).toHaveBeenCalledTimes(1)
    }
  )

  it.each([
    { name: 'image-only cover', text: '', pageBreak: false, savedCover: false, showsCover: true },
    {
      name: 'cover alongside text',
      text: 'Garden guide',
      pageBreak: false,
      savedCover: false,
      showsCover: true
    },
    {
      name: 'image on a later page',
      text: 'Garden guide',
      pageBreak: true,
      savedCover: false,
      showsCover: false
    },
    {
      name: 'stored cover takes precedence',
      text: 'Garden guide',
      pageBreak: false,
      savedCover: true,
      showsCover: true
    }
  ])('previews a Word document with $name', async ({ text, pageBreak, savedCover, showsCover }) => {
    const dir = makeTempDir('pv-word-picture-')
    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(dir)
    const coordinator = new DocumentGalleryPreviewCoordinator({ catalog: db })
    coordinatorsToClose.push(coordinator)
    const image = await sharp({
      create: { width: 480, height: 240, channels: 3, background: '#2663a0' }
    })
      .png()
      .toBuffer()
    const alternate = await sharp({
      create: { width: 120, height: 240, channels: 3, background: '#a06326' }
    })
      .png()
      .toBuffer()
    const doc = Buffer.from(
      zipSync({
        'word/document.xml': strToU8(
          `<w:document><w:body>${text ? `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>` : ''}<w:p><w:r>${pageBreak ? '<w:br w:type="page"/>' : ''}<w:drawing><a:blip r:embed="rIdCover"/></w:drawing></w:r></w:p></w:body></w:document>`
        ),
        'word/_rels/document.xml.rels': strToU8(
          '<Relationships><Relationship Id="rIdCover" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>'
        ),
        'word/media/unused.png': alternate,
        'word/media/image1.png': image,
        ...(savedCover ? { 'docProps/thumbnail.png': alternate } : {})
      })
    )
    const id = addDocumentFixture(
      db,
      dir,
      join(dir, 'pictures.docx'),
      'pictures.docx',
      '.docx',
      doc
    )
    const tile = await coordinator.getDocumentTile({ fileLocationId: id })
    expect(tile.text).toBe(text || null)
    if (!showsCover) {
      expect(tile.image).toBeNull()
      return
    }
    expect(tile.image).toMatch(/^data:image\/png;base64,/)
    const output = await sharp(Buffer.from(tile.image!.split(',')[1]!, 'base64')).metadata()
    expect(output.width).toBeLessThanOrEqual(240)
    expect(output.height).toBeLessThanOrEqual(312)
    expect(output.width! > output.height!).toBe(!savedCover)
  })

  it('previews Word and rich text documents before text extraction, with an icon for a malformed file', async () => {
    const dir = makeTempDir('pv-office-covers-')
    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(dir)
    const coordinator = new DocumentGalleryPreviewCoordinator({ catalog: db })
    coordinatorsToClose.push(coordinator)
    const files = [
      {
        name: 'form.docx',
        content: Buffer.from(
          zipSync({
            'word/document.xml': strToU8(
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Application form</w:t></w:r></w:p></w:body></w:document>'
            )
          })
        ),
        text: 'Application form'
      },
      {
        name: 'form.rtf',
        content: Buffer.from(String.raw`{\rtf1\ansi Rich text form}`),
        text: 'Rich text form'
      },
      { name: 'bad.docx', content: Buffer.from('Incomplete document'), text: null }
    ]
    for (const file of files) {
      const path = join(dir, file.name)
      const id = addDocumentFixture(db, dir, path, file.name, extname(file.name), file.content)
      expect(await coordinator.getDocumentTile({ fileLocationId: id })).toEqual({
        image: null,
        text: file.text
      })
      expect(readFileSync(path)).toEqual(file.content)
    }
  })

  it('renders a bounded, nonblank PNG from the first PDF page', async () => {
    const pdf = buildSyntheticPdfBuffer([{ kind: 'native-text', lines: ['Cabin reservation'] }])
    const image = await renderPdfCover(pdf)
    expect(image).toMatch(/^data:image\/png;base64,/)
    const png = sharp(Buffer.from(image.split(',')[1]!, 'base64'))
    const metadata = await png.metadata()
    expect(metadata.width).toBeLessThanOrEqual(240)
    expect(metadata.height).toBeLessThanOrEqual(312)
    const stats = await png.stats()
    expect(stats.channels[0]?.stdev).toBeGreaterThan(0)
  })

  it('reads a small plain-text excerpt and supports UTF-16, Windows-1252, and binary NUL rejection', () => {
    expect(readTextCover(Buffer.from('  Weekend checklist\nWater the plants'))).toBe(
      'Weekend checklist\nWater the plants'
    )
    expect(readTextCover(Buffer.from('\uFEFFReceipt', 'utf16le'))).toBe('Receipt')
    expect(readTextCover(Buffer.from('a'.repeat(500)))).toHaveLength(220)

    // Windows-1252 / Latin-1 fallback when invalid UTF-8 bytes exist
    const latin1Text = Buffer.from([
      0x43, 0x61, 0x66, 0xe9, 0x20, 0xa9, 0x20, 0x32, 0x30, 0x32, 0x35
    ])
    expect(readTextCover(latin1Text)).toBe('Café © 2025')
    const win1252Quotes = Buffer.from([0x93, 0x52, 0x65, 0x63, 0x65, 0x69, 0x70, 0x74, 0x94])
    expect(readTextCover(win1252Quotes)).toContain('Receipt')

    // Reject binary payloads containing NUL bytes
    expect(readTextCover(Buffer.from('Hello\0World'))).toBeNull()
  })

  it('rejects malformed or encrypted PDFs cleanly', async () => {
    await expect(renderPdfCover(Buffer.from('not a pdf'))).rejects.toThrow()
    await expect(renderPdfCover(buildEncryptedPdf())).rejects.toThrow()
  })
})

describe('DocumentGalleryPreviewCoordinator', () => {
  const VALID_1X1_PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j56sAAAAASUVORK5CYII='

  function writeControllableWorker(dir: string, logPath: string): string {
    const workerPath = join(dir, 'test-tile-worker.cjs')
    writeFileSync(
      workerPath,
      `
      const { appendFileSync } = require('node:fs');
      const { parentPort, threadId } = require('node:worker_threads');
      const VALID_PNG = ${JSON.stringify(VALID_1X1_PNG)};
      parentPort.on('message', (msg) => {
        const text = Buffer.from(msg.bytes).toString('utf8');
        appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ id: msg.id, threadId, tag: text.slice(0, 24) }) + '\\n');
        if (text.includes('STALL_FOREVER')) {
          // Deliberately never reply so the coordinator deadline terminates and replaces this worker.
          return;
        }
        if (text.includes('DELAY_SHORT')) {
          setTimeout(() => {
            parentPort.postMessage({ id: msg.id, ok: true, image: VALID_PNG });
          }, 80);
          return;
        }
        parentPort.postMessage({ id: msg.id, ok: true, image: VALID_PNG });
      });
      `,
      'utf8'
    )
    return workerPath
  }

  it('recovers from a stalled PDF via deadline, keeps text previews independent, and keeps main thread responsive', async () => {
    const dir = makeTempDir('pv-coord-stall-')
    const rootDir = join(dir, 'docs')
    mkdirSync(rootDir)
    const workerLog = join(dir, 'worker-calls.jsonl')
    const workerPath = writeControllableWorker(dir, workerLog)

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const stalledPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'stalled.pdf'),
      'stalled.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 STALL_FOREVER')
    )
    const fastTxtId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'quick.txt'),
      'quick.txt',
      '.txt',
      Buffer.from('Quick plain-text preview')
    )
    const nextPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'healthy.pdf'),
      'healthy.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 HEALTHY_PDF')
    )

    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      workerScriptPath: workerPath,
      // Allow cold worker startup on shared runners, well below the 5s app deadline.
      pdfRenderTimeoutMs: 1000
    })
    coordinatorsToClose.push(coord)

    const stalledStart = Date.now()
    const stalledPromise = coord.getDocumentTile({
      fileLocationId: stalledPdfId,
      requestId: 'r-stall'
    })
    const nextPdfPromise = coord.getDocumentTile({ fileLocationId: nextPdfId, requestId: 'r-next' })

    // Text preview must complete immediately without waiting for the stalled PDF deadline.
    const txtStart = Date.now()
    const txtTile = await coord.getDocumentTile({ fileLocationId: fastTxtId, requestId: 'r-txt' })
    const txtElapsed = Date.now() - txtStart
    expect(txtTile).toEqual({ image: null, text: 'Quick plain-text preview' })
    expect(txtElapsed).toBeLessThan(100)

    // Event loop stays responsive while the stalled PDF is running.
    let timerFiredBeforeDeadline = false
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        timerFiredBeforeDeadline = true
        resolve()
      }, 15)
    )
    expect(timerFiredBeforeDeadline).toBe(true)

    const [stalledTile, nextTile] = await Promise.all([stalledPromise, nextPdfPromise])
    expect(Date.now() - stalledStart).toBeGreaterThanOrEqual(950)
    const calls = readFileSync(workerLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { threadId: number; tag: string })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.tag).toContain('STALL_FOREVER')
    expect(calls[1]!.tag).toContain('HEALTHY_PDF')
    expect(calls[1]!.threadId).not.toBe(calls[0]!.threadId)
    expect(stalledTile).toEqual({ image: null, text: null })
    expect(nextTile).toEqual({ image: VALID_1X1_PNG, text: null })
  })

  it('supports shared in-flight request cancellation without canceling other visible tiles and drops queued requests', async () => {
    const dir = makeTempDir('pv-coord-cancel-')
    const rootDir = join(dir, 'docs')
    mkdirSync(rootDir)
    const workerLog = join(dir, 'worker-calls.jsonl')
    const workerPath = writeControllableWorker(dir, workerLog)

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const sharedPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'shared.pdf'),
      'shared.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 DELAY_SHORT')
    )
    const queuedPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'queued.pdf'),
      'queued.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 QUEUED_SHOULD_DROP')
    )

    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      workerScriptPath: workerPath,
      pdfRenderTimeoutMs: 2_000
    })
    coordinatorsToClose.push(coord)

    const callerA = coord.getDocumentTile({ fileLocationId: sharedPdfId, requestId: 'tile-a' })
    const callerB = coord.getDocumentTile({ fileLocationId: sharedPdfId, requestId: 'tile-b' })
    const queuedCaller = coord.getDocumentTile({
      fileLocationId: queuedPdfId,
      requestId: 'tile-queued'
    })

    // Cancel caller A (shared) and the queued caller before the active render completes.
    expect(coord.cancelTileRequest('tile-a')).toBe(true)
    expect(coord.cancelTileRequest('tile-queued')).toBe(true)
    expect(coord.cancelTileRequest('non-existent')).toBe(false)

    expect(await callerA).toEqual({ image: null, text: null })
    expect(await queuedCaller).toEqual({ image: null, text: null })
    expect(await callerB).toEqual({ image: VALID_1X1_PNG, text: null })

    // Verify queued.pdf was dropped before ever reaching the worker.
    const logContent = statSync(workerLog).size > 0 ? readFileSync(workerLog, 'utf8') : ''
    expect(logContent).toContain('DELAY_SHORT')
    expect(logContent).not.toContain('QUEUED_SHOULD_DROP')
  })

  it('evicts LRU entries by entry count and byte cap and invalidates on file revision changes', async () => {
    const dir = makeTempDir('pv-coord-lru-')
    const rootDir = join(dir, 'docs')
    mkdirSync(rootDir)

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const f1 = join(rootDir, 'doc1.txt')
    const f2 = join(rootDir, 'doc2.txt')
    const f3 = join(rootDir, 'doc3.txt')
    const id1 = addDocumentFixture(
      db,
      rootDir,
      f1,
      'doc1.txt',
      '.txt',
      Buffer.from('First doc text')
    )
    const id2 = addDocumentFixture(
      db,
      rootDir,
      f2,
      'doc2.txt',
      '.txt',
      Buffer.from('Second doc text')
    )
    const id3 = addDocumentFixture(
      db,
      rootDir,
      f3,
      'doc3.txt',
      '.txt',
      Buffer.from('Third doc text')
    )

    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      maxCacheEntries: 2,
      maxCacheBytes: 1024 * 1024
    })
    coordinatorsToClose.push(coord)

    expect(await coord.getDocumentTile({ fileLocationId: id1 })).toEqual({
      image: null,
      text: 'First doc text'
    })
    expect(await coord.getDocumentTile({ fileLocationId: id2 })).toEqual({
      image: null,
      text: 'Second doc text'
    })

    // Refresh id1 recency via cache hit, then add id3 -> id2 (LRU) should be evicted, not id1.
    expect(await coord.getDocumentTile({ fileLocationId: id1 })).toEqual({
      image: null,
      text: 'First doc text'
    })
    expect(await coord.getDocumentTile({ fileLocationId: id3 })).toEqual({
      image: null,
      text: 'Third doc text'
    })
    expect(coord.getDiagnostics().cacheEntries).toBe(2)

    // Delete doc2 on disk: if evicted, requesting id2 returns emptyTile; if id1 is still cached, deleting f1 still hits cache.
    rmSync(f1)
    rmSync(f2)
    expect(await coord.getDocumentTile({ fileLocationId: id1 })).toEqual({
      image: null,
      text: 'First doc text'
    })
    expect(await coord.getDocumentTile({ fileLocationId: id2 })).toEqual({
      image: null,
      text: null
    })

    // Default cache holds >= 100 entries (two full 50-document pages) without evicting the first entry.
    const largeCoord = new DocumentGalleryPreviewCoordinator({ catalog: db })
    coordinatorsToClose.push(largeCoord)
    const hundredIds: number[] = []
    for (let i = 0; i < 100; i++) {
      hundredIds.push(
        addDocumentFixture(
          db,
          rootDir,
          join(rootDir, `page-${i}.txt`),
          `page-${i}.txt`,
          '.txt',
          Buffer.from(`Page item ${i}`)
        )
      )
    }
    for (const id of hundredIds) {
      await largeCoord.getDocumentTile({ fileLocationId: id })
    }
    expect(largeCoord.getDiagnostics().cacheEntries).toBe(100)

    // Byte-cap eviction respects maxCacheBytes
    const byteCappedCoord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      maxCacheEntries: 128,
      maxCacheBytes: 1024
    })
    coordinatorsToClose.push(byteCappedCoord)
    for (let i = 0; i < 10; i++) {
      const longBuf = Buffer.from(`${i}-` + 'x'.repeat(210))
      const longId = addDocumentFixture(
        db,
        rootDir,
        join(rootDir, `long-${i}.txt`),
        `long-${i}.txt`,
        '.txt',
        longBuf
      )
      await byteCappedCoord.getDocumentTile({ fileLocationId: longId })
    }
    expect(byteCappedCoord.getDiagnostics().cacheBytes).toBeLessThanOrEqual(1024)
    expect(byteCappedCoord.getDiagnostics().cacheEntries).toBeLessThan(10)

    // Revision change on id3 invalidates cache key and serves new text.
    const newText = Buffer.from('Third doc updated revision')
    writeFileSync(f3, newText)
    const updatedTime = new Date(Date.now() + 5_000)
    utimesSync(f3, updatedTime, updatedTime)
    const stUpdated = statSync(f3)
    db.persistDiscoveryBatch(rootDir, [
      {
        originalPath: f3,
        fileName: 'doc3.txt',
        extension: '.txt',
        category: 'document',
        byteSize: newText.byteLength,
        birthtimeMs: stUpdated.birthtimeMs,
        mtimeMs: stUpdated.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    expect(await coord.getDocumentTile({ fileLocationId: id3 })).toEqual({
      image: null,
      text: 'Third doc updated revision'
    })
  })

  it('handles real worker PDF rendering, password/malformed/unsupported files, and verified vault-copy fallback', async () => {
    const dir = makeTempDir('pv-coord-real-')
    const rootDir = join(dir, 'docs')
    const vaultDir = join(dir, 'vault')
    mkdirSync(rootDir)
    mkdirSync(vaultDir)

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const realPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'real.pdf'),
      'real.pdf',
      '.pdf',
      buildSyntheticPdfBuffer([{ kind: 'native-text', lines: ['Real PDF Worker Cover'] }])
    )
    const encryptedPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'locked.pdf'),
      'locked.pdf',
      '.pdf',
      buildEncryptedPdf()
    )
    const corruptPdfId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'bad.pdf'),
      'bad.pdf',
      '.pdf',
      Buffer.from('not really a pdf')
    )
    const unsupportedId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'legacy.doc'),
      'legacy.doc',
      '.doc',
      Buffer.from('legacy binary doc')
    )

    // Vault copy fallback when original is missing, plus tampered vault copy fail-closed
    const vaultText = Buffer.from('Recovered from verified vault copy')
    const vaultSha = sha256Hex(vaultText)
    const missingOrigPath = join(rootDir, 'vaulted.txt')
    const vaultedId = addDocumentFixture(
      db,
      rootDir,
      missingOrigPath,
      'vaulted.txt',
      '.txt',
      vaultText,
      {
        hash: vaultSha
      }
    )
    rmSync(missingOrigPath)

    const relPath = `files/${vaultSha.slice(0, 2)}/${vaultSha}/vaulted.txt`
    mkdirSync(join(vaultDir, 'files', vaultSha.slice(0, 2), vaultSha), { recursive: true })
    writeFileSync(join(vaultDir, relPath), vaultText)
    db.registerVault({
      vaultId: 'v-1',
      vaultPath: vaultDir,
      name: 'Test Vault',
      createdAtMs: Date.now()
    })
    db.recordVaultCopy({
      vaultId: 'v-1',
      sha256: vaultSha,
      byteSize: vaultText.byteLength,
      relativePath: relPath,
      manifestRelativePath: `files/${vaultSha.slice(0, 2)}/${vaultSha}/manifest.json`,
      verifiedAtMs: Date.now()
    })

    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      pdfRenderTimeoutMs: 10_000
    })
    coordinatorsToClose.push(coord)

    const realTile = await coord.getDocumentTile({ fileLocationId: realPdfId })
    expect(realTile.image).toMatch(/^data:image\/png;base64,/)
    expect(realTile.text).toBeNull()

    expect(await coord.getDocumentTile({ fileLocationId: encryptedPdfId })).toEqual({
      image: null,
      text: null
    })
    expect(await coord.getDocumentTile({ fileLocationId: corruptPdfId })).toEqual({
      image: null,
      text: null
    })
    expect(await coord.getDocumentTile({ fileLocationId: unsupportedId })).toEqual({
      image: null,
      text: null
    })
    expect(await coord.getDocumentTile({ fileLocationId: vaultedId })).toEqual({
      image: null,
      text: 'Recovered from verified vault copy'
    })

    // Tampered vault copy must fail closed (same byte length, altered payload)
    const tamperedText = Buffer.from('Original vault content 123')
    const tamperedSha = sha256Hex(tamperedText)
    const tamperedOrig = join(rootDir, 'tampered.txt')
    const tamperedId = addDocumentFixture(
      db,
      rootDir,
      tamperedOrig,
      'tampered.txt',
      '.txt',
      tamperedText,
      { hash: tamperedSha }
    )
    rmSync(tamperedOrig)
    const tamperedRel = `files/${tamperedSha.slice(0, 2)}/${tamperedSha}/tampered.txt`
    mkdirSync(join(vaultDir, 'files', tamperedSha.slice(0, 2), tamperedSha), { recursive: true })
    writeFileSync(join(vaultDir, tamperedRel), Buffer.from('TAMPERED vault content 123'))
    db.recordVaultCopy({
      vaultId: 'v-1',
      sha256: tamperedSha,
      byteSize: tamperedText.byteLength,
      relativePath: tamperedRel,
      manifestRelativePath: `files/${tamperedSha.slice(0, 2)}/${tamperedSha}/manifest.json`,
      verifiedAtMs: Date.now()
    })
    expect(await coord.getDocumentTile({ fileLocationId: tamperedId })).toEqual({
      image: null,
      text: null
    })
  })

  it('bounds stalled file reads on removable/network paths, recovers later PDFs and text, and prevents orphan buildup', async () => {
    const dir = makeTempDir('pv-coord-stalled-read-')
    const rootDir = join(dir, 'docs')
    mkdirSync(rootDir)
    const workerLog = join(dir, 'worker-calls.jsonl')
    const workerPath = writeControllableWorker(dir, workerLog)

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const stalledPdfPath = join(rootDir, 'slow-share.pdf')
    const healthyPdfPath = join(rootDir, 'healthy-next.pdf')
    const stalledTxtPath = join(rootDir, 'slow-share.txt')
    const healthyTxtPath = join(rootDir, 'healthy-note.txt')

    const stalledPdfId = addDocumentFixture(
      db,
      rootDir,
      stalledPdfPath,
      'slow-share.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 SLOW_SHARE')
    )
    const healthyPdfId = addDocumentFixture(
      db,
      rootDir,
      healthyPdfPath,
      'healthy-next.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 HEALTHY_NEXT')
    )
    const stalledTxtId = addDocumentFixture(
      db,
      rootDir,
      stalledTxtPath,
      'slow-share.txt',
      '.txt',
      Buffer.from('Slow share text')
    )
    const healthyTxtId = addDocumentFixture(
      db,
      rootDir,
      healthyTxtPath,
      'healthy-note.txt',
      '.txt',
      Buffer.from('Fast local note')
    )

    const releaseStalls: Array<() => void> = []
    const fsDeps = {
      ...DEFAULT_SOURCE_READER_FS_DEPS,
      open: (async (
        targetPath: Parameters<typeof DEFAULT_SOURCE_READER_FS_DEPS.open>[0],
        flags: string
      ) => {
        const p = String(targetPath)
        if (p === stalledPdfPath || p === stalledTxtPath) {
          await new Promise<void>((resolve) => {
            releaseStalls.push(resolve)
          })
        }
        return DEFAULT_SOURCE_READER_FS_DEPS.open(targetPath, flags)
      }) as typeof DEFAULT_SOURCE_READER_FS_DEPS.open
    }

    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      workerScriptPath: workerPath,
      pdfRenderTimeoutMs: 120,
      textReadTimeoutMs: 120,
      maxOrphanedReads: 2,
      fsDeps
    })
    coordinatorsToClose.push(coord)

    const stalledPdfPromise = coord.getDocumentTile({
      fileLocationId: stalledPdfId,
      requestId: 'stall-pdf-1'
    })
    const healthyPdfPromise = coord.getDocumentTile({
      fileLocationId: healthyPdfId,
      requestId: 'healthy-pdf'
    })

    // Text preview continues promptly while the PDF file read is stalled.
    expect(await coord.getDocumentTile({ fileLocationId: healthyTxtId })).toEqual({
      image: null,
      text: 'Fast local note'
    })

    // Stalled PDF falls back to empty icon tile and healthy PDF behind it still renders.
    expect(await stalledPdfPromise).toEqual({ image: null, text: null })
    expect(await healthyPdfPromise).toEqual({ image: VALID_1X1_PNG, text: null })

    // Stalled text read also times out and repeated stalls respect maxOrphanedReads = 2.
    expect(
      await coord.getDocumentTile({ fileLocationId: stalledTxtId, requestId: 'stall-txt-1' })
    ).toEqual({
      image: null,
      text: null
    })
    expect(coord.getDiagnostics().orphanedReads).toBe(2)

    // A third stalled request is rejected fast because maxOrphanedReads is reached.
    const fastRejectStart = Date.now()
    expect(
      await coord.getDocumentTile({
        fileLocationId: stalledPdfId,
        requestId: 'stall-pdf-over-cap'
      })
    ).toEqual({ image: null, text: null })
    expect(Date.now() - fastRejectStart).toBeLessThan(60)
    expect(coord.getDiagnostics().orphanedReads).toBe(2)

    // When stalled I/O unblocks, aborted reads clean up and orphanedReads returns to 0.
    while (releaseStalls.length > 0) {
      releaseStalls.pop()!()
    }
    await new Promise((r) => setTimeout(r, 30))
    expect(coord.getDiagnostics().orphanedReads).toBe(0)
  })

  it('preempts an abandoned active PDF render when another visible PDF is waiting', async () => {
    const dir = makeTempDir('pv-coord-preempt-')
    const rootDir = join(dir, 'docs')
    mkdirSync(rootDir)
    const workerPath = join(dir, 'preempt-worker.cjs')
    writeFileSync(
      workerPath,
      `
      const { parentPort } = require('node:worker_threads');
      const VALID_PNG = ${JSON.stringify(VALID_1X1_PNG)};
      parentPort.on('message', (msg) => {
        const text = Buffer.from(msg.bytes).toString('utf8');
        if (text.includes('VERY_SLOW_ABANDONED')) {
          setTimeout(() => {
            parentPort.postMessage({ id: msg.id, ok: true, image: VALID_PNG });
          }, 3000);
          return;
        }
        parentPort.postMessage({ id: msg.id, ok: true, image: VALID_PNG });
      });
      `,
      'utf8'
    )

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const slowId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'abandoned.pdf'),
      'abandoned.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 VERY_SLOW_ABANDONED')
    )
    const fastId = addDocumentFixture(
      db,
      rootDir,
      join(rootDir, 'visible.pdf'),
      'visible.pdf',
      '.pdf',
      Buffer.from('%PDF-1.4 FAST_VISIBLE')
    )

    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      workerScriptPath: workerPath,
      pdfRenderTimeoutMs: 5_000
    })
    coordinatorsToClose.push(coord)

    const abandonedPromise = coord.getDocumentTile({
      fileLocationId: slowId,
      requestId: 'abandoned'
    })
    await new Promise((r) => setTimeout(r, 40))

    const visibleStart = Date.now()
    const visiblePromise = coord.getDocumentTile({ fileLocationId: fastId, requestId: 'visible' })
    expect(coord.cancelTileRequest('abandoned')).toBe(true)

    expect(await abandonedPromise).toEqual({ image: null, text: null })
    expect(await visiblePromise).toEqual({ image: VALID_1X1_PNG, text: null })
    expect(Date.now() - visibleStart).toBeLessThan(1_000)
  })

  it.skipIf(process.platform !== 'win32')(
    'rejects live Windows NTFS directory junctions outside approved source roots without altering target',
    async () => {
      const dir = makeTempDir('pv-coord-junction-')
      const rootDir = join(dir, 'approved-root')
      const outsideDir = join(dir, 'outside-secret')
      const junctionDir = join(rootDir, 'junction-link')
      mkdirSync(rootDir)
      mkdirSync(outsideDir)

      const secretPath = join(outsideDir, 'secret.txt')
      writeFileSync(secretPath, 'OUTSIDE SECRET DATA')
      symlinkSync(outsideDir, junctionDir, 'junction')

      try {
        const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
        dbsToClose.push(db)
        db.registerSource(rootDir)

        const viaJunctionPath = join(junctionDir, 'secret.txt')
        const st = statSync(viaJunctionPath)
        db.persistDiscoveryBatch(rootDir, [
          {
            originalPath: viaJunctionPath,
            fileName: 'secret.txt',
            extension: '.txt',
            category: 'document',
            byteSize: st.size,
            birthtimeMs: st.birthtimeMs,
            mtimeMs: st.mtimeMs,
            discoveredAtMs: Date.now()
          }
        ])
        const rec = db.getFileLocationByPath(viaJunctionPath)!

        const coord = new DocumentGalleryPreviewCoordinator({ catalog: db })
        coordinatorsToClose.push(coord)

        expect(await coord.getDocumentTile({ fileLocationId: rec.id })).toEqual({
          image: null,
          text: null
        })
        expect(readFileSync(secretPath, 'utf8')).toBe('OUTSIDE SECRET DATA')
      } finally {
        rmdirSync(junctionDir)
      }
    }
  )

  it('R2-HIGH-1 & R2-HIGH-2. Rejects DOCX zip entries whose actual inflated bytes exceed cap despite spoofed originalSize, and aborts/awaits active text jobs during shutdown', async () => {
    // Craft a ZIP containing an oversized PNG-prefixed thumbnail (9 MiB > 8 MiB cap) whose header originalSize is spoofed to 128 bytes
    const oversizedPayload = Buffer.alloc(9 * 1024 * 1024, 0)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversizedPayload, 0)
    const realZip = Buffer.from(
      zipSync({
        'docProps/thumbnail.png': [oversizedPayload, { level: 9 }]
      })
    )
    // Patch local file header (PK\x03\x04 + 22) and central directory header (PK\x01\x02 + 24) uncompressed sizes from 9 MiB to 128
    const lfh = realZip.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    const cdh = realZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    expect(lfh).toBeGreaterThanOrEqual(0)
    expect(cdh).toBeGreaterThan(lfh)
    realZip.writeUInt32LE(128, lfh + 22)
    realZip.writeUInt32LE(128, cdh + 24)

    // With unzipSync trusting originalSize, it inflates 9 MiB and hits sharp/passes invalid PNG or wastes memory;
    // with streaming metered Unzip, it must abort/reject cleanly without calling sharp and return null.
    const spySharp = vi.fn()
    vi.doMock('sharp', () => ({ default: spySharp }))
    await expect(renderDocxPicture(realZip)).resolves.toBeNull()
    expect(spySharp).not.toHaveBeenCalled()
    vi.doUnmock('sharp')

    // Verify DocumentGalleryPreviewCoordinator.shutdown() aborts/awaits activeTextJobs before resolving
    const dir = makeTempDir('pv-coord-shutdown-text-')
    const rootDir = join(dir, 'root')
    mkdirSync(rootDir)
    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbsToClose.push(db)
    db.registerSource(rootDir)

    const txtPath = join(rootDir, 'stalled.txt')
    const txtId = addDocumentFixture(
      db,
      rootDir,
      txtPath,
      'stalled.txt',
      '.txt',
      Buffer.from('Hello shutdown text')
    )
    let releaseOpen!: () => void
    const openEntered = new Promise<void>((resolve) => {
      releaseOpen = resolve
    })
    let finishRead!: () => void
    const fsDeps = {
      ...DEFAULT_SOURCE_READER_FS_DEPS,
      open: (async (
        targetPath: Parameters<typeof DEFAULT_SOURCE_READER_FS_DEPS.open>[0],
        flags: string
      ) => {
        releaseOpen()
        await new Promise<void>((resolve) => {
          finishRead = resolve
        })
        return DEFAULT_SOURCE_READER_FS_DEPS.open(targetPath, flags)
      }) as typeof DEFAULT_SOURCE_READER_FS_DEPS.open
    }
    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      textReadTimeoutMs: 5_000,
      fsDeps
    })
    const tilePromise = coord.getDocumentTile({ fileLocationId: txtId, requestId: 'text-shutdown' })
    await openEntered
    expect(coord.getDiagnostics().activeTextJobs).toBe(1)

    let shutdownResolved = false
    const shutdownPromise = coord.shutdown().then(() => {
      shutdownResolved = true
    })
    await Promise.resolve()
    // shutdown() must wait until in-flight activeTextJobs exit cleanly before resolving
    expect(shutdownResolved).toBe(false)
    finishRead()
    await shutdownPromise
    expect(coord.getDiagnostics().activeTextJobs).toBe(0)
    await expect(tilePromise).resolves.toEqual({ image: null, text: null })
  })
})
