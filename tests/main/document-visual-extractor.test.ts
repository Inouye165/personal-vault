// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION } from '../../src/main/services/catalog/migrations'
import {
  extractImagesFromDocxBuffer,
  extractVisualsFromDocumentFile
} from '../../src/main/services/documents/visual-extractor'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

// Minimal 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002010100a2398ea50000000049454e44ae426082',
  'hex'
)

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

describe('Phase D1: Document embedded-image visual extractor & Migration 30', () => {
  it('creates document_visual_embeddings table in Migration 30', () => {
    const catalog = CatalogDatabase.open({ catalogPath: ':memory:' })
    try {
      expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(30)
      const row = catalog
        .getRawDb()
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='document_visual_embeddings';"
        )
        .get() as { name: string } | undefined
      expect(row?.name).toBe('document_visual_embeddings')
    } finally {
      catalog.close()
    }
  })

  it('extracts embedded DOCX word/media images safely without modifying source file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-doc-vis-'))
    tempRoots.push(dir)
    const docxPath = join(dir, 'travel_notes_42.docx')
    const archive = zipSync({
      'word/document.xml': Buffer.from(
        '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>'
      ),
      'word/media/img1.png': TINY_PNG,
      'word/media/ignore.bin': Buffer.from('not-an-image')
    })
    writeFileSync(docxPath, archive)
    const beforeHash = sha256(readFileSync(docxPath))

    const res = await extractVisualsFromDocumentFile(docxPath)
    expect(res.visuals).toHaveLength(1)
    expect(res.visuals[0]?.sourceKind).toBe('docx_image')
    expect(res.visuals[0]?.imageRef).toBe('word/media/img1.png')
    expect(res.visuals[0]?.mimeType).toBe('image/png')
    expect(Buffer.compare(res.visuals[0]!.bytes, TINY_PNG)).toBe(0)
    expect(res.skippedCount).toBe(1)
    expect(res.truncated).toBe(false)
    expect(sha256(readFileSync(docxPath))).toBe(beforeHash)
  })

  it('enforces maxImages bound on DOCX archives', () => {
    const archive = zipSync({
      'word/media/a.png': TINY_PNG,
      'word/media/b.png': TINY_PNG,
      'word/media/c.png': TINY_PNG
    })
    const res = extractImagesFromDocxBuffer(archive, { maxImages: 2 })
    expect(res.visuals).toHaveLength(2)
    expect(res.truncated).toBe(true)
    expect(res.reason).toBe('limit_reached')
  })
})
