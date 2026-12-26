// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from '../../src/main/services/catalog/migrations'

describe('Catalog Migration 26', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('upgrades a v25 database cleanly to v26 while preserving existing records', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-mig26-'))
    dirs.push(dir)
    const dbPath = join(dir, 'catalog.db')

    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(26)

    // Create a v25 database manually using MIGRATIONS <= 25
    const raw = new DatabaseSync(dbPath)
    raw.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);'
    )
    // Batch fixture DDL before closing and testing the actual on-disk upgrade.
    raw.exec('BEGIN')
    for (const m of MIGRATIONS.filter((mig) => mig.version <= 25).sort(
      (a, b) => a.version - b.version
    )) {
      m.up(raw)
      raw
        .prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);')
        .run(m.version, m.name, 1000)
    }
    raw.exec('COMMIT')

    // Seed v25 identity, collection, and source/file
    raw
      .prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, created_at_ms, updated_at_ms)
         VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 1, 1000, 1000);`
      )
      .run()
    raw
      .prepare(
        `INSERT INTO collections (name, normalized_name, created_at_ms, updated_at_ms)
         VALUES ('Summer', 'summer', 1000, 1000);`
      )
      .run()
    raw.close()

    // Reopen through CatalogDatabase (triggers Migration 26)
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      const ver = db.prepare('SELECT MAX(version) as v FROM schema_migrations;').get() as {
        v: number
      }
      expect(ver.v).toBeGreaterThanOrEqual(26)

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table';").all() as { name: string }[]
      ).map((t) => t.name)
      expect(tables).toContain('photo_favorites')
      expect(tables).toContain('home_dismissed_memories')

      const idCols = (
        db.prepare("PRAGMA table_info('identities');").all() as { name: string }[]
      ).map((c) => c.name)
      expect(idCols).toContain('is_pinned')
      expect(idCols).toContain('last_viewed_at_ms')

      const dobby = db
        .prepare('SELECT display_name, is_pinned, last_viewed_at_ms FROM identities WHERE id = ?;')
        .get('id-dobby') as {
        display_name: string
        is_pinned: number
        last_viewed_at_ms: number | null
      }
      expect(dobby.display_name).toBe('Dobby')
      expect(dobby.is_pinned).toBe(0)
      expect(dobby.last_viewed_at_ms).toBeNull()

      const cols = catalog.listCollections()
      expect(cols.items.map((c) => c.name)).toEqual(['Summer'])
    } finally {
      catalog.close()
    }
  })
})
