// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog'

describe('CatalogDatabase source listing and non-destructive removal', () => {
  let root: string
  let catalog: CatalogDatabase
  let folderA: string
  let folderB: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pv-sources-'))
    folderA = join(root, 'folder-a')
    folderB = join(root, 'folder-b')
    mkdirSync(folderA, { recursive: true })
    mkdirSync(folderB, { recursive: true })
    writeFileSync(join(folderA, 'a.jpg'), 'a')
    writeFileSync(join(folderB, 'b.jpg'), 'b')
    catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.db') })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('lists connected sources with item counts and removes a source without touching disk files', () => {
    const now = Date.now()
    catalog.persistDiscoveryBatch(folderA, [
      {
        originalPath: join(folderA, 'a.jpg'),
        fileName: 'a.jpg',
        extension: '.jpg',
        byteSize: 1,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now,
        category: 'photo'
      }
    ])
    catalog.persistDiscoveryBatch(folderB, [
      {
        originalPath: join(folderB, 'b.jpg'),
        fileName: 'b.jpg',
        extension: '.jpg',
        byteSize: 1,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now,
        category: 'photo'
      }
    ])

    const sources = catalog.listSourcesWithCounts()
    expect(sources).toHaveLength(2)
    expect(sources[0]?.itemCount).toBe(1)
    expect(sources[1]?.itemCount).toBe(1)

    const removed = catalog.removeSource(sources[0]!.id)
    expect(removed).toBe(true)

    const remaining = catalog.listSourcesWithCounts()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.rootPath).toBe(folderB)
    expect(catalog.countFileLocations()).toBe(1)
    // Original file on disk must still exist
    expect(remaining[0]?.id).toBe(sources[1]!.id)
    expect(() => statSync(join(folderA, 'a.jpg'))).not.toThrow()
  })
})
