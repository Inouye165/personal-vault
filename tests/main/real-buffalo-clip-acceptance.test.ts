// @vitest-environment node
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { DocumentVisualSearchCoordinator } from '../../src/main/services/documents/visual-search-coordinator'
import { resolveVerifiedClipModelDir } from '../helpers/verified-model-paths'

const MODEL_DIR = resolveVerifiedClipModelDir()
const FIXTURE_DIR = join(process.cwd(), 'temp', 'real-visual-fixtures')

const HAS_REAL_MODEL = existsSync(join(MODEL_DIR, 'onnx', 'vision_model_quantized.onnx'))
const HAS_REAL_PHOTOS =
  existsSync(join(FIXTURE_DIR, 'sample-a.jpg')) &&
  existsSync(join(FIXTURE_DIR, 'sample-b.jpg')) &&
  existsSync(join(FIXTURE_DIR, 'sample-c.jpg')) &&
  existsSync(join(FIXTURE_DIR, 'sample-d.jpg'))

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Builds a minimal valid PDF with NO metadata, NO text mentioning any subject,
 * an optional blank page 1, and an embedded JPEG image placed on `imagePage`.
 */
async function buildCleanImagePdf(
  jpegBytes: Buffer,
  options: { blankLeadingPage?: boolean } = {}
): Promise<Buffer> {
  // Re-encode stripping ALL EXIF/IPTC/XMP metadata
  const stripped = await sharp(jpegBytes).jpeg({ quality: 90 }).toBuffer()
  const meta = await sharp(stripped).metadata()
  const w = meta.width ?? 320
  const h = meta.height ?? 240
  const scale = Math.min(480 / w, 480 / h, 1)
  const drawW = Math.round(w * scale)
  const drawH = Math.round(h * scale)
  const drawX = Math.round((612 - drawW) / 2)
  const drawY = Math.round((792 - drawH) / 2)

  const objects: Buffer[] = []
  const addObj = (body: Buffer | string): number => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body)
    return objects.length
  }

  const catalogId = addObj('') // placeholder 1
  const pagesId = addObj('') // placeholder 2
  const imgId = addObj(
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${stripped.length} >>\nstream\n`,
        'latin1'
      ),
      stripped,
      Buffer.from('\nendstream', 'latin1')
    ])
  )

  const pageIds: number[] = []
  if (options.blankLeadingPage) {
    const emptyContent = Buffer.from('BT /F1 12 Tf 72 720 Td (Item 1) Tj ET', 'latin1')
    const emptyContentId = addObj(
      Buffer.concat([
        Buffer.from(`<< /Length ${emptyContent.length} >>\nstream\n`, 'latin1'),
        emptyContent,
        Buffer.from('\nendstream', 'latin1')
      ])
    )
    const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    const page1Id = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${emptyContentId} 0 R >>`
    )
    pageIds.push(page1Id)
  }

  const imgCmd = Buffer.from(`q ${drawW} 0 0 ${drawH} ${drawX} ${drawY} cm /Im0 Do Q`, 'latin1')
  const imgContentId = addObj(
    Buffer.concat([
      Buffer.from(`<< /Length ${imgCmd.length} >>\nstream\n`, 'latin1'),
      imgCmd,
      Buffer.from('\nendstream', 'latin1')
    ])
  )
  const imgPageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${imgContentId} 0 R >>`
  )
  pageIds.push(imgPageId)

  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1')
  objects[pagesId - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    'latin1'
  )

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = [0]
  let cursor = parts[0]!.length

  for (let i = 0; i < objects.length; i++) {
    offsets.push(cursor)
    const chunk = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
      objects[i]!,
      Buffer.from('\nendobj\n', 'latin1')
    ])
    parts.push(chunk)
    cursor += chunk.length
  }

  const xrefOffset = cursor
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(Buffer.from(xref, 'latin1'))

  return Buffer.concat(parts)
}

async function buildCleanImageDocx(jpegBytes: Buffer, internalName: string): Promise<Buffer> {
  // Strip ALL EXIF/IPTC/XMP metadata
  const stripped = await sharp(jpegBytes).jpeg({ quality: 90 }).toBuffer()
  return Buffer.from(
    zipSync({
      'word/document.xml': Buffer.from(
        '<w:document><w:body><w:p><w:r><w:t>Neutral record</w:t></w:r></w:p></w:body></w:document>'
      ),
      [`word/media/${internalName}`]: stripped
    })
  )
}

function registerDoc(
  catalog: CatalogDatabase,
  sourceId: number,
  filePath: string,
  fileName: string,
  ext: string,
  bytes: Buffer
): { fileLocationId: number; observationId: number; sha: string } {
  const db = catalog.getRawDb()
  const now = Date.now()
  const digest = sha256(bytes)
  const loc = db
    .prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, 'document', ?, ?)`
    )
    .run(sourceId, filePath, filePath.toLowerCase(), fileName, ext, now, now)
  const fileLocationId = Number(loc.lastInsertRowid)
  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(fileLocationId, bytes.length, now, now, now, now)
  const observationId = Number(obs.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run(fileLocationId, observationId, digest, bytes.length, now, now)
  return { fileLocationId, observationId, sha: digest }
}

describe.skipIf(!HAS_REAL_MODEL || !HAS_REAL_PHOTOS)(
  'Phase F: Mandatory Real Buffalo / Bison CLIP Acceptance Test (no mocks)',
  () => {
    let workDir: string
    let dbPath: string
    const origHashes = new Map<string, string>()

    beforeAll(async () => {
      workDir = mkdtempSync(join(tmpdir(), 'pv-real-buffalo-'))
      dbPath = join(workDir, 'vault-catalog.db')

      const bisonJpg = readFileSync(join(FIXTURE_DIR, 'sample-a.jpg'))
      const eagleJpg = readFileSync(join(FIXTURE_DIR, 'sample-b.jpg'))
      const lighthouseJpg = readFileSync(join(FIXTURE_DIR, 'sample-c.jpg'))
      const catJpg = readFileSync(join(FIXTURE_DIR, 'sample-d.jpg'))

      // Neutral filenames, zero text/metadata identifying any subject
      const files: Array<[string, Buffer]> = [
        ['doc-01.pdf', await buildCleanImagePdf(bisonJpg, { blankLeadingPage: true })],
        ['doc-02.docx', await buildCleanImageDocx(bisonJpg, 'img_01.jpg')],
        ['doc-03.pdf', await buildCleanImagePdf(eagleJpg)],
        ['doc-04.docx', await buildCleanImageDocx(lighthouseJpg, 'img_02.jpg')],
        ['doc-05.pdf', await buildCleanImagePdf(catJpg)]
      ]
      for (const [name, buf] of files) {
        const p = join(workDir, name)
        writeFileSync(p, buf)
        origHashes.set(p, sha256(buf))
      }
    }, 60_000)

    afterAll(() => {
      for (const [p, expected] of origHashes.entries()) {
        expect(sha256(readFileSync(p))).toBe(expected)
      }
      rmSync(workDir, { recursive: true, force: true })
    })

    it('finds real bison PDF (page 2) & DOCX for "buffalo", generalizes to eagle & lighthouse, persists across restart, and invalidates stale content', async () => {
      // 1. First session: index all 5 documents using the REAL pinned local CLIP ViT-B/32 model
      const catalog1 = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const source = catalog1.registerSource(workDir)
        for (const name of [
          'doc-01.pdf',
          'doc-02.docx',
          'doc-03.pdf',
          'doc-04.docx',
          'doc-05.pdf'
        ]) {
          const p = join(workDir, name)
          const buf = readFileSync(p)
          const ext = name.endsWith('.pdf') ? '.pdf' : '.docx'
          registerDoc(catalog1, source.id, p, name, ext, buf)
        }

        const coord1 = new DocumentVisualSearchCoordinator({
          catalog: catalog1,
          getModelInstallDir: () => MODEL_DIR
        })
        try {
          const summary = await coord1.indexPendingDocuments({ limit: 10 })
          expect(summary.modelReady).toBe(true)
          expect(summary.indexedDocuments).toBe(5)
          expect(summary.coverage.pendingDocuments).toBe(0)
          expect(summary.embeddingsStored).toBe(6) // doc-01 has 2 pages + 4 single-image docs

          // Search 1: "buffalo" (REAL CLIP text + vision embeddings, NO mocks!)
          const buffaloRes = await coord1.searchByText('buffalo', { limit: 5, minScore: 0.15 })
          console.log(
            '[REAL CLIP "buffalo"]',
            buffaloRes.matches.map(
              (m) => `${m.originalFilename}:${m.score.toFixed(4)} (${m.provenanceLabel})`
            )
          )
          expect(buffaloRes.matches.length).toBeGreaterThanOrEqual(2)
          const top2 = buffaloRes.matches
            .slice(0, 2)
            .map((m) => m.originalFilename)
            .sort()
          expect(top2).toEqual(['doc-01.pdf', 'doc-02.docx'])
          const pdfHit = buffaloRes.matches.find((m) => m.originalFilename === 'doc-01.pdf')
          expect(pdfHit?.provenanceLabel).toBe('Found in image on page 2')

          // Search 2: "bald eagle" generalization
          const eagleRes = await coord1.searchByText('bald eagle', { limit: 5, minScore: 0.15 })
          console.log(
            '[REAL CLIP "bald eagle"]',
            eagleRes.matches.map(
              (m) => `${m.originalFilename}:${m.score.toFixed(4)} (${m.provenanceLabel})`
            )
          )
          expect(eagleRes.matches[0]?.originalFilename).toBe('doc-03.pdf')

          // Search 3: "lighthouse" generalization
          const lighthouseRes = await coord1.searchByText('lighthouse', {
            limit: 5,
            minScore: 0.15
          })
          console.log(
            '[REAL CLIP "lighthouse"]',
            lighthouseRes.matches.map(
              (m) => `${m.originalFilename}:${m.score.toFixed(4)} (${m.provenanceLabel})`
            )
          )
          expect(lighthouseRes.matches[0]?.originalFilename).toBe('doc-04.docx')
        } finally {
          await coord1.dispose()
        }
      } finally {
        catalog1.close()
      }

      // 2. Restart session: reopen catalog fresh, verify persistence WITHOUT re-indexing!
      const catalog2 = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const coord2 = new DocumentVisualSearchCoordinator({
          catalog: catalog2,
          getModelInstallDir: () => MODEL_DIR
        })
        try {
          const cov = coord2.getCoverage()
          expect(cov.indexedDocuments).toBe(5)
          expect(cov.pendingDocuments).toBe(0)

          const afterRestart = await coord2.searchByText('buffalo', { limit: 5, minScore: 0.15 })
          const top2After = afterRestart.matches
            .slice(0, 2)
            .map((m) => m.originalFilename)
            .sort()
          expect(top2After).toEqual(['doc-01.pdf', 'doc-02.docx'])

          // 3. Stale invalidation: simulate content change on doc-02.docx
          const db = catalog2.getRawDb()
          db.prepare(
            `UPDATE hash_observations SET is_active = 0
             WHERE file_location_id = (SELECT id FROM file_locations WHERE file_name = 'doc-02.docx')`
          ).run()
          const afterInvalidation = await coord2.searchByText('buffalo', {
            limit: 5,
            minScore: 0.15
          })
          expect(afterInvalidation.matches.some((m) => m.originalFilename === 'doc-02.docx')).toBe(
            false
          )
          expect(afterInvalidation.matches[0]?.originalFilename).toBe('doc-01.pdf')
        } finally {
          await coord2.dispose()
        }
      } finally {
        catalog2.close()
      }
    }, 120_000)
  }
)
