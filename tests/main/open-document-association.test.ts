// @vitest-environment node

import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  hasWindowsFileAssociation,
  openCatalogedDocument
} from '../../src/main/services/documents/open-document'

const tempDirs: string[] = []
const dbsToClose: CatalogDatabase[] = []

function makeFixture(extension = '.docx') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pv-open-assoc-')))
  tempDirs.push(dir)
  const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
  dbsToClose.push(db)
  db.registerSource(dir)
  const fileName = `sample${extension}`
  const filePath = join(dir, fileName)
  const bytes = Buffer.from('Disposable association test')
  writeFileSync(filePath, bytes)
  const st = statSync(filePath)
  db.persistDiscoveryBatch(dir, [
    {
      originalPath: filePath,
      fileName,
      extension,
      category: 'document',
      byteSize: bytes.byteLength,
      birthtimeMs: st.birthtimeMs,
      mtimeMs: st.mtimeMs,
      discoveredAtMs: Date.now()
    }
  ])
  return { db, fileLocationId: db.getFileLocationByPath(filePath)!.id }
}

afterEach(() => {
  while (dbsToClose.length > 0) dbsToClose.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('openCatalogedDocument unassociated-app feedback', () => {
  it('returns plain-language app-picker notice when openPath succeeds with no default app', async () => {
    const { db, fileLocationId } = makeFixture('.docx')
    const openPath = vi.fn().mockResolvedValue('')
    const hasAssociatedApp = vi.fn().mockResolvedValue(false)

    const result = await openCatalogedDocument(db, fileLocationId, openPath, undefined, {
      hasAssociatedApp
    })

    expect(openPath).toHaveBeenCalledTimes(1)
    expect(hasAssociatedApp).toHaveBeenCalledWith('.docx')
    expect(result.error).toBeNull()
    expect(result.notice).toMatch(/app picker|default app/i)
  })

  it('omits notice when a default app is associated', async () => {
    const { db, fileLocationId } = makeFixture('.docx')
    const openPath = vi.fn().mockResolvedValue('')
    const hasAssociatedApp = vi.fn().mockResolvedValue(true)

    const result = await openCatalogedDocument(db, fileLocationId, openPath, undefined, {
      hasAssociatedApp
    })

    expect(result).toEqual({ error: null })
  })

  it('omits notice when association check is indeterminate (null)', async () => {
    const { db, fileLocationId } = makeFixture('.docx')
    const openPath = vi.fn().mockResolvedValue('')
    const hasAssociatedApp = vi.fn().mockResolvedValue(null)

    const result = await openCatalogedDocument(db, fileLocationId, openPath, undefined, {
      hasAssociatedApp
    })

    expect(result).toEqual({ error: null })
  })

  it('still returns error when openPath returns a non-empty error string', async () => {
    const { db, fileLocationId } = makeFixture('.docx')
    const openPath = vi.fn().mockResolvedValue('No application associated')
    const hasAssociatedApp = vi.fn().mockResolvedValue(false)

    const result = await openCatalogedDocument(db, fileLocationId, openPath, undefined, {
      hasAssociatedApp
    })

    expect(result.error).toMatch(/couldn’t open/i)
    expect(result.notice).toBeUndefined()
    expect(hasAssociatedApp).not.toHaveBeenCalled()
  })

  it('hasWindowsFileAssociation rejects invalid extensions safely', async () => {
    expect(await hasWindowsFileAssociation('docx')).toBeNull()
    expect(await hasWindowsFileAssociation('.bad ext')).toBeNull()
  })

  it('hasWindowsFileAssociation checks UserChoiceLatest precedence and open command', async () => {
    const queryValue = vi.fn(async (key: string, valueName?: string) => {
      if (key.endsWith('UserChoiceLatest\\ProgId') && valueName === 'ProgId') {
        return { status: 'found' as const, stdout: '    ProgId    REG_SZ    LibreOffice.Docx\r\n' }
      }
      if (key === 'HKCR\\LibreOffice.Docx\\shell\\open\\command') {
        return {
          status: 'found' as const,
          stdout:
            '    (Default)    REG_SZ    "C:\\Program Files\\LibreOffice\\program\\swriter.exe" "%1"\r\n'
        }
      }
      return { status: 'missing' as const, stdout: '' }
    })

    expect(await hasWindowsFileAssociation('.docx', { platform: 'win32', queryValue })).toBe(true)
  })

  it('hasWindowsFileAssociation returns false for dangling ProgId without open command or DelegateExecute', async () => {
    const queryValue = vi.fn(async (key: string) => {
      if (key === 'HKCR\\.docx') {
        return { status: 'found' as const, stdout: '    (Default)    REG_SZ    docxfile\r\n' }
      }
      return { status: 'missing' as const, stdout: '' }
    })

    expect(await hasWindowsFileAssociation('.docx', { platform: 'win32', queryValue })).toBe(false)
  })

  it('hasWindowsFileAssociation supports DelegateExecute handlers', async () => {
    const queryValue = vi.fn(async (key: string, valueName?: string) => {
      if (key.endsWith('UserChoice') && valueName === 'ProgId') {
        return { status: 'found' as const, stdout: '    ProgId    REG_SZ    AppXHandler\r\n' }
      }
      if (key === 'HKCR\\AppXHandler\\shell\\open' && valueName === 'DelegateExecute') {
        return {
          status: 'found' as const,
          stdout: '    DelegateExecute    REG_SZ    {4ED3A719-CEA8-4BD9-910D-E252F997AFC2}\r\n'
        }
      }
      return { status: 'missing' as const, stdout: '' }
    })

    expect(await hasWindowsFileAssociation('.docx', { platform: 'win32', queryValue })).toBe(true)
  })

  it('hasWindowsFileAssociation treats "(value not set)" as unassociated', async () => {
    const queryValue = vi.fn(async (key: string) => {
      if (key === 'HKCR\\.docx') {
        return {
          status: 'found' as const,
          stdout: 'HKEY_CLASSES_ROOT\\.docx\r\n    (Default)    REG_SZ    (value not set)\r\n'
        }
      }
      return { status: 'missing' as const, stdout: '' }
    })

    expect(await hasWindowsFileAssociation('.docx', { platform: 'win32', queryValue })).toBe(false)
  })

  it('hasWindowsFileAssociation returns null on unexpected registry query error', async () => {
    const queryValue = vi.fn(async () => ({ status: 'error' as const, stdout: '' }))
    expect(await hasWindowsFileAssociation('.docx', { platform: 'win32', queryValue })).toBeNull()
  })

  it.skipIf(process.platform !== 'win32')(
    'detects real host Windows association state without throwing for .docx vs unknown extension',
    async () => {
      const docxAssoc = await hasWindowsFileAssociation('.docx')
      expect([true, false]).toContain(docxAssoc)
      expect(await hasWindowsFileAssociation('.pvunassoc99')).toBe(false)
    }
  )
})
