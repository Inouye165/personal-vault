import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { readTextCover, renderPdfCover } from '../../src/main/services/documents/gallery-preview'
import { buildSyntheticPdfBuffer } from '../helpers/ocr-synthetic-fixtures'

describe('document gallery covers', () => {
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

  it('reads a small plain-text excerpt and supports Windows Unicode text', () => {
    expect(readTextCover(Buffer.from('  Weekend checklist\nWater the plants'))).toBe(
      'Weekend checklist\nWater the plants'
    )
    expect(readTextCover(Buffer.from('\uFEFFReceipt', 'utf16le'))).toBe('Receipt')
    expect(readTextCover(Buffer.from('a'.repeat(500)))).toHaveLength(220)
  })
})
