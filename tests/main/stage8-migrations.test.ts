// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  CURRENT_SCHEMA_VERSION,
  MIGRATIONS,
  checkSchemaCompatibility
} from '../../src/main/services/catalog/migrations'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function makeDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pv-stage8-mig-${name}-`))
  tempRoots.push(dir)
  return join(dir, 'vault-catalog.db')
}

function buildHistoricalDb(dbPath: string, targetVersion: number): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at_ms INTEGER NOT NULL
      );
    `)
    const now = Date.now()
    // One transaction for the whole fixture: without it every DDL statement is its own
    // durable commit (an fsync each), which dominated runtime on slow Windows CI disks.
    db.exec('BEGIN IMMEDIATE;')
    for (const mig of MIGRATIONS) {
      if (mig.version > targetVersion) break
      mig.up(db)
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);'
      ).run(mig.version, mig.name, now)
    }
    db.exec('COMMIT;')
  } finally {
    db.close()
  }
}

describe('Stage 8 C2: Database Migrations & Recovery', () => {
  it.each([1, 19, 24, 26, 27, 28])(
    `upgrades historical schema v%i cleanly to current v${CURRENT_SCHEMA_VERSION} and is idempotent on restart`,
    (startVersion) => {
      const dbPath = makeDbPath(`v${startVersion}`)
      buildHistoricalDb(dbPath, startVersion)

      const firstOpen = CatalogDatabase.open({ catalogPath: dbPath })
      const max1 = (
        firstOpen.getRawDb().prepare('SELECT MAX(version) as v FROM schema_migrations;').get() as {
          v: number
        }
      ).v
      expect(max1).toBe(CURRENT_SCHEMA_VERSION)

      const tables = new Set(
        (
          firstOpen
            .getRawDb()
            .prepare("SELECT name FROM sqlite_master WHERE type='table';")
            .all() as Array<{ name: string }>
        ).map((r) => r.name)
      )
      expect(tables.has('identities')).toBe(true)
      expect(tables.has('identity_life_story_preferences')).toBe(true)
      expect(tables.has('identity_milestone_overrides')).toBe(true)
      firstOpen.close()

      // Repeated startup must remain idempotent
      const secondOpen = CatalogDatabase.open({ catalogPath: dbPath })
      const max2 = (
        secondOpen.getRawDb().prepare('SELECT MAX(version) as v FROM schema_migrations;').get() as {
          v: number
        }
      ).v
      expect(max2).toBe(CURRENT_SCHEMA_VERSION)
      secondOpen.close()
    }
  )

  it('rejects a future unsupported schema version (v999) without mutating the database', () => {
    const dbPath = makeDbPath('future-v999')
    buildHistoricalDb(dbPath, CURRENT_SCHEMA_VERSION)
    const db = new DatabaseSync(dbPath)
    db.prepare(
      'INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);'
    ).run(999, 'future_unreleased_migration', Date.now())
    try {
      expect(() => checkSchemaCompatibility(db)).toThrow(/unsupported/i)
      const count = (
        db.prepare('SELECT COUNT(*) as c FROM schema_migrations WHERE version = 999;').get() as {
          c: number
        }
      ).c
      expect(count).toBe(1)
    } finally {
      db.close()
    }
  })

  it('rolls back an interrupted migration transaction cleanly so retry succeeds', () => {
    const dbPath = makeDbPath('rollback')
    buildHistoricalDb(dbPath, 28)

    const db = new DatabaseSync(dbPath)
    db.exec('BEGIN IMMEDIATE;')
    db.exec('CREATE TABLE identity_life_story_preferences (identity_id TEXT PRIMARY KEY);')
    db.exec('ROLLBACK;')
    db.close()

    const reopened = CatalogDatabase.open({ catalogPath: dbPath })
    const cols = (
      reopened
        .getRawDb()
        .prepare('PRAGMA table_info(identity_life_story_preferences);')
        .all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(cols).toContain('view_mode')
    expect(cols).toContain('slideshow_interval_ms')
    reopened.close()
  })
})
