// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from '../../src/main/services/catalog/migrations'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function buildPopulatedDb(version: number): string {
  const dir = mkdtempSync(join(tmpdir(), `pv-pop-mig-v${version}-`))
  tempRoots.push(dir)
  const dbPath = join(dir, 'vault-catalog.db')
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
    db.exec('BEGIN IMMEDIATE;')
    for (const m of MIGRATIONS) {
      if (m.version > version) break
      m.up(db)
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);'
      ).run(m.version, m.name, now)
    }
    db.exec('COMMIT;')

    // Core immutable facts present from v1 onwards
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES ('D:\\Historic', 'd:\\historic', ?, ?);`
        )
        .run(now, now).lastInsertRowid
    )
    if (version === 1) {
      const fileId = Number(
        db
          .prepare(
            `INSERT INTO file_locations (
               source_id, original_path, normalized_path, file_name, extension, category,
               byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, first_discovered_at_ms, last_seen_at_ms
             ) VALUES (?, 'D:\\Historic\\beach.jpg', 'd:\\historic\\beach.jpg', 'beach.jpg', '.jpg', 'photo', 4096, ?, ?, ?, ?);`
          )
          .run(sourceId, now - 5000, now - 1000, now, now).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, 4096, ?, ?, 1);`
      ).run(fileId, 'b'.repeat(64), now - 1000, now)
      return dbPath
    }

    const fileId = Number(
      db
        .prepare(
          `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
           VALUES (?, 'D:\\Historic\\beach.jpg', 'd:\\historic\\beach.jpg', 'beach.jpg', '.jpg', 'photo', ?, ?);`
        )
        .run(sourceId, now, now).lastInsertRowid
    )
    const obsId = Number(
      db
        .prepare(
          `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
           VALUES (?, 4096, ?, ?, ?, ?, 1);`
        )
        .run(fileId, now - 5000, now - 1000, now, now).lastInsertRowid
    )
    db.prepare(
      `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
       VALUES (?, ?, ?, 4096, ?, ?, 1);`
    ).run(fileId, obsId, 'b'.repeat(64), now - 1000, now)

    if (version >= 19) {
      db.prepare(
        `INSERT INTO backup_destinations (id, name, kind, target_path, encryption_mode, created_at_ms, updated_at_ms)
         VALUES ('hist-dest', 'Archive Drive', 'local_fs', 'E:\\Archive', 'aes-256-gcm-v1', ?, ?);`
      ).run(now, now)
      db.prepare(
        `INSERT INTO collections (name, normalized_name, created_at_ms, updated_at_ms)
         VALUES ('Summer Trips', 'summer trips', ?, ?);`
      ).run(now, now)
    }

    if (version >= 26) {
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, birth_precision, birth_date_iso, created_at_ms, updated_at_ms)
         VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 1, 'exact', '2022-05-01', ?, ?);`
      ).run(now, now)
      db.prepare(
        `INSERT INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
         VALUES ('id-dobby', 'Dobster', 'dobster', ?);`
      ).run(now)
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-hist', ?, ?, ?, 'rev-hist', 'pet', 'dog', 0.1, 0.1, 0.5, 0.5, 'user_manual', 'id-dobby', 'confirmed', 1, ?, ?);`
      ).run(fileId, obsId, 'b'.repeat(64), now, now)
      db.prepare(
        `INSERT INTO photo_favorites (file_location_id, discovery_observation_id, content_sha256, is_favorite, is_current, favorited_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 1, 1, ?, ?);`
      ).run(fileId, obsId, 'b'.repeat(64), now, now)
    }
  } finally {
    db.close()
  }
  return dbPath
}

describe('Phase A4: Populated historical database migrations (logical before/after)', () => {
  it.each([1, 19, 24, 26, 27, 28])(
    'preserves all populated records, immutable facts, and FK integrity when upgrading v%i -> v29',
    (startVersion) => {
      const dbPath = buildPopulatedDb(startVersion)

      const migrated = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const db = migrated.getRawDb()
        const maxVer = (
          db.prepare('SELECT MAX(version) as v FROM schema_migrations;').get() as { v: number }
        ).v
        expect(maxVer).toBe(CURRENT_SCHEMA_VERSION)

        // Foreign key integrity check must return zero violations
        const fkViolations = db.prepare('PRAGMA foreign_key_check;').all()
        expect(fkViolations).toEqual([])

        // Immutable original facts must survive unchanged
        const fileRow = db
          .prepare('SELECT original_path, file_name, extension, category FROM file_locations;')
          .get() as Record<string, unknown>
        expect(fileRow).toEqual({
          original_path: 'D:\\Historic\\beach.jpg',
          file_name: 'beach.jpg',
          extension: '.jpg',
          category: 'photo'
        })
        const hashRow = db
          .prepare('SELECT sha256, observed_byte_size FROM hash_observations WHERE is_active = 1;')
          .get() as { sha256: string; observed_byte_size: number }
        expect(hashRow).toEqual({ sha256: 'b'.repeat(64), observed_byte_size: 4096 })

        if (startVersion >= 19) {
          const dest = db
            .prepare(
              "SELECT name, encryption_mode FROM backup_destinations WHERE id = 'hist-dest';"
            )
            .get() as { name: string; encryption_mode: string }
          expect(dest).toEqual({ name: 'Archive Drive', encryption_mode: 'aes-256-gcm-v1' })
          const col = db
            .prepare("SELECT name FROM collections WHERE normalized_name = 'summer trips';")
            .get() as { name: string }
          expect(col.name).toBe('Summer Trips')
        }

        if (startVersion >= 26) {
          const dobby = db
            .prepare("SELECT display_name, birth_date_iso FROM identities WHERE id = 'id-dobby';")
            .get() as { display_name: string; birth_date_iso: string }
          expect(dobby).toEqual({ display_name: 'Dobby', birth_date_iso: '2022-05-01' })
          const alias = db
            .prepare("SELECT alias FROM identity_aliases WHERE identity_id = 'id-dobby';")
            .get() as { alias: string }
          expect(alias.alias).toBe('Dobster')
          const obs = db
            .prepare(
              "SELECT assignment_state, identity_id FROM identity_observations WHERE id = 'obs-hist';"
            )
            .get() as { assignment_state: string; identity_id: string }
          expect(obs).toEqual({ assignment_state: 'confirmed', identity_id: 'id-dobby' })
          const fav = db
            .prepare('SELECT is_favorite FROM photo_favorites WHERE is_current = 1;')
            .get() as { is_favorite: number }
          expect(fav.is_favorite).toBe(1)
        }
      } finally {
        migrated.close()
      }

      // Idempotent second open
      const second = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        expect(
          (
            second.getRawDb().prepare('SELECT COUNT(*) as c FROM file_locations;').get() as {
              c: number
            }
          ).c
        ).toBe(1)
      } finally {
        second.close()
      }
    }
  )
})
