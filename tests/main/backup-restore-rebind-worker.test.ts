// @vitest-environment node
/**
 * Personal Vault — Batch 5 Section 3B:
 * Off-main-thread backup restore catalog rebind and media count worker tests.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  readCatalogMediaCounts,
  readCatalogMediaCountsAsync,
  rebindRestoredCatalogSqliteAsync
} from '../../src/main/services/backup/restore'
import { rebindCatalogSqliteSync } from '../../src/main/services/backup/restore-rebind-worker'
import * as workerPathModule from '../../src/main/services/worker-path'
import { BackupRestoreError } from '../../src/main/services/backup/errors'
import { normalizePathForLookup } from '../../src/main/services/catalog/path-normalization'

function createMinimalRestoreDb(dbPath: string, vaultId: string, originalVaultPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = DELETE;

      CREATE TABLE vaults (
        vault_id TEXT PRIMARY KEY,
        vault_path TEXT NOT NULL,
        normalized_vault_path TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE scan_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL
      );

      CREATE TABLE vault_imports (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(vault_id),
        status TEXT NOT NULL
      );

      CREATE TABLE similarity_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE semantic_index_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE photo_metadata_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE document_extraction_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE document_ocr_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE document_semantic_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE document_classification_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE export_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE backup_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE identity_index_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);

      CREATE TABLE video_recovery_records (
        id TEXT PRIMARY KEY,
        derived_path TEXT
      );

      CREATE TABLE file_locations (
        id INTEGER PRIMARY KEY,
        category TEXT NOT NULL,
        media_kind TEXT
      );

      CREATE TABLE discovery_observations (
        id INTEGER PRIMARY KEY,
        file_location_id INTEGER NOT NULL REFERENCES file_locations(id),
        byte_size INTEGER NOT NULL,
        is_current INTEGER NOT NULL
      );

      CREATE TABLE hash_observations (
        id INTEGER PRIMARY KEY,
        discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id),
        sha256 TEXT NOT NULL,
        observed_byte_size INTEGER NOT NULL,
        is_active INTEGER NOT NULL
      );

      CREATE TABLE vault_copies (
        id INTEGER PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(vault_id),
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL
      );
    `)

    db.prepare(
      'INSERT INTO vaults (vault_id, vault_path, normalized_vault_path, updated_at_ms) VALUES (?, ?, ?, ?)'
    ).run(vaultId, originalVaultPath, normalizePathForLookup(originalVaultPath), 1000)
  } finally {
    db.close()
  }
}

describe('Backup restore rebind worker (Batch 5 Section 3B)', () => {
  let rootDir: string

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-restore-rebind-worker-'))
  })

  afterEach(() => {
    if (existsSync(rootDir)) {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('rebinds vault path, marks running/paused jobs interrupted, clears video derived_path, and leaves a valid readable DB', async () => {
    const dbPath = join(rootDir, 'catalog.db')
    const oldVaultDir = join(rootDir, 'old-vault')
    const newVaultDir = join(rootDir, 'new-vault')
    const vaultId = 'vault-rebind-happy'
    createMinimalRestoreDb(dbPath, vaultId, oldVaultDir)

    const db = new DatabaseSync(dbPath)
    try {
      db.prepare(
        "INSERT INTO scan_jobs (id, status) VALUES ('s1', 'running'), ('s2', 'paused'), ('s3', 'completed')"
      ).run()
      db.prepare(
        "INSERT INTO vault_imports (id, vault_id, status) VALUES ('vi1', ?, 'running'), ('vi2', ?, 'completed')"
      ).run(vaultId, vaultId)
      db.prepare("INSERT INTO similarity_jobs (id, status) VALUES ('sim1', 'paused')").run()
      db.prepare("INSERT INTO semantic_index_jobs (id, status) VALUES ('sem1', 'running')").run()
      db.prepare("INSERT INTO photo_metadata_jobs (id, status) VALUES ('pm1', 'running')").run()
      db.prepare("INSERT INTO document_extraction_jobs (id, status) VALUES ('de1', 'paused')").run()
      db.prepare("INSERT INTO document_ocr_jobs (id, status) VALUES ('do1', 'running')").run()
      db.prepare("INSERT INTO document_semantic_jobs (id, status) VALUES ('ds1', 'paused')").run()
      db.prepare(
        "INSERT INTO document_classification_jobs (id, status) VALUES ('dc1', 'running')"
      ).run()
      db.prepare("INSERT INTO export_jobs (id, status) VALUES ('ex1', 'paused')").run()
      db.prepare("INSERT INTO backup_jobs (id, status) VALUES ('bk1', 'running')").run()
      db.prepare("INSERT INTO identity_index_jobs (id, status) VALUES ('id1', 'paused')").run()
      db.prepare(
        "INSERT INTO video_recovery_records (id, derived_path) VALUES ('vr1', 'C:\\\\old\\\\derived.mp4'), ('vr2', NULL)"
      ).run()
    } finally {
      db.close()
    }

    await rebindRestoredCatalogSqliteAsync(dbPath, newVaultDir, vaultId)

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const vaultRow = verifyDb
        .prepare(
          'SELECT vault_path, normalized_vault_path, updated_at_ms FROM vaults WHERE vault_id = ?'
        )
        .get(vaultId) as {
        vault_path: string
        normalized_vault_path: string
        updated_at_ms: number
      }
      expect(vaultRow.vault_path).toBe(newVaultDir)
      expect(vaultRow.normalized_vault_path).toBe(normalizePathForLookup(newVaultDir))
      expect(vaultRow.updated_at_ms).toBeGreaterThan(1000)

      const scanRows = verifyDb
        .prepare('SELECT id, status FROM scan_jobs ORDER BY id')
        .all() as Array<{ id: string; status: string }>
      expect(scanRows).toEqual([
        { id: 's1', status: 'interrupted' },
        { id: 's2', status: 'interrupted' },
        { id: 's3', status: 'completed' }
      ])

      const importRows = verifyDb
        .prepare('SELECT id, status FROM vault_imports ORDER BY id')
        .all() as Array<{ id: string; status: string }>
      expect(importRows).toEqual([
        { id: 'vi1', status: 'interrupted' },
        { id: 'vi2', status: 'completed' }
      ])

      const jobTables = [
        'similarity_jobs',
        'semantic_index_jobs',
        'photo_metadata_jobs',
        'document_extraction_jobs',
        'document_ocr_jobs',
        'document_semantic_jobs',
        'document_classification_jobs',
        'export_jobs',
        'backup_jobs',
        'identity_index_jobs'
      ]
      for (const table of jobTables) {
        const row = verifyDb.prepare(`SELECT status FROM ${table}`).get() as { status: string }
        expect(row.status).toBe('interrupted')
      }

      const vrRows = verifyDb
        .prepare('SELECT id, derived_path FROM video_recovery_records ORDER BY id')
        .all() as Array<{ id: string; derived_path: string | null }>
      expect(vrRows).toEqual([
        { id: 'vr1', derived_path: null },
        { id: 'vr2', derived_path: null }
      ])

      const integrity = verifyDb.prepare('PRAGMA integrity_check;').get() as {
        integrity_check: string
      }
      expect(integrity.integrity_check).toBe('ok')
      expect(verifyDb.prepare('PRAGMA foreign_key_check;').all()).toEqual([])
    } finally {
      verifyDb.close()
    }
  })

  it('rejects rebind when vault_id row is missing or foreign key check fails', async () => {
    const missingVaultDb = join(rootDir, 'missing-vault.db')
    createMinimalRestoreDb(missingVaultDb, 'actual-vault', join(rootDir, 'v1'))

    await expect(
      rebindRestoredCatalogSqliteAsync(missingVaultDb, join(rootDir, 'v2'), 'wrong-vault')
    ).rejects.toThrow(/Expected 1 vault row/i)

    const fkDb = join(rootDir, 'fk-fail.db')
    createMinimalRestoreDb(fkDb, 'vault-fk', join(rootDir, 'v1'))
    const db = new DatabaseSync(fkDb)
    try {
      db.exec('PRAGMA foreign_keys = OFF;')
      db.prepare(
        "INSERT INTO vault_imports (id, vault_id, status) VALUES ('bad', 'nonexistent', 'completed')"
      ).run()
    } finally {
      db.close()
    }

    await expect(
      rebindRestoredCatalogSqliteAsync(fkDb, join(rootDir, 'v2'), 'vault-fk')
    ).rejects.toThrow(/foreign_key_check/i)
  })

  it('rejects rebind when database file is corrupt or fails integrity_check', async () => {
    const corruptDb = join(rootDir, 'corrupt.db')
    mkdirSync(rootDir, { recursive: true })
    writeFileSync(corruptDb, Buffer.from('not-a-valid-sqlite-database-at-all'))

    await expect(
      rebindRestoredCatalogSqliteAsync(corruptDb, join(rootDir, 'v2'), 'vault-1')
    ).rejects.toThrow(BackupRestoreError)

    // Corrupt a byte inside an untouched secondary index leaf page so SQLite opens the DB
    // and executes the rebind transaction, then fails post-rebind PRAGMA integrity_check.
    const idxCorruptDb = join(rootDir, 'integrity-fail.db')
    createMinimalRestoreDb(idxCorruptDb, 'vault-ic', join(rootDir, 'v1'))
    const db = new DatabaseSync(idxCorruptDb)
    try {
      db.exec('CREATE INDEX idx_fl_marker ON file_locations(category);')
      const ins = db.prepare(
        'INSERT INTO file_locations (id, category, media_kind) VALUES (?, ?, ?)'
      )
      for (let i = 1; i <= 400; i++) {
        ins.run(i, `INTEGRITY_MARKER_${String(i).padStart(4, '0')}`, 'photo')
      }
    } finally {
      db.close()
    }
    const raw = Buffer.from(readFileSync(idxCorruptDb))
    const marker = Buffer.from('INTEGRITY_MARKER_0200')
    const firstIdx = raw.indexOf(marker)
    const secondIdx = raw.indexOf(marker, firstIdx + marker.length)
    expect(secondIdx).toBeGreaterThan(firstIdx)
    // Flip a character inside the secondary index entry to break table/index consistency
    raw[secondIdx] = 'X'.charCodeAt(0)
    writeFileSync(idxCorruptDb, raw)

    await expect(
      rebindRestoredCatalogSqliteAsync(idxCorruptDb, join(rootDir, 'v2'), 'vault-ic')
    ).rejects.toThrow(/integrity_check/i)
  })

  it('computes media counts matching the synchronous baseline exactly', async () => {
    const dbPath = join(rootDir, 'counts.db')
    const vaultId = 'vault-counts'
    createMinimalRestoreDb(dbPath, vaultId, join(rootDir, 'v1'))

    const db = new DatabaseSync(dbPath)
    try {
      const insertLoc = db.prepare(
        'INSERT INTO file_locations (id, category, media_kind) VALUES (?, ?, ?)'
      )
      const insertDisc = db.prepare(
        'INSERT INTO discovery_observations (id, file_location_id, byte_size, is_current) VALUES (?, ?, ?, 1)'
      )
      const insertHash = db.prepare(
        'INSERT INTO hash_observations (id, discovery_observation_id, sha256, observed_byte_size, is_active) VALUES (?, ?, ?, ?, 1)'
      )
      const insertCopy = db.prepare(
        'INSERT INTO vault_copies (id, vault_id, sha256, byte_size) VALUES (?, ?, ?, ?)'
      )

      // 3 photos, 2 videos, 1 document
      const entries = [
        { id: 1, category: 'photo', mediaKind: 'photo', sha: 'aaa1', size: 100 },
        { id: 2, category: 'photo', mediaKind: null, sha: 'aaa2', size: 101 },
        { id: 3, category: 'image', mediaKind: 'photo', sha: 'AAA3', size: 102 },
        { id: 4, category: 'photo', mediaKind: 'video', sha: 'bbb1', size: 200 },
        { id: 5, category: 'video', mediaKind: 'video', sha: 'bbb2', size: 201 },
        { id: 6, category: 'document', mediaKind: 'document', sha: 'ccc1', size: 300 }
      ]
      for (const e of entries) {
        insertLoc.run(e.id, e.category, e.mediaKind)
        insertDisc.run(e.id, e.id, e.size)
        insertHash.run(e.id, e.id, e.sha, e.size)
        insertCopy.run(e.id, vaultId, e.sha.toLowerCase(), e.size)
      }
    } finally {
      db.close()
    }

    const vaultInfo = { vaultId, copyCount: 6 }
    expect(await readCatalogMediaCountsAsync(dbPath, vaultInfo)).toEqual(
      readCatalogMediaCounts(dbPath, vaultInfo)
    )
    expect(await readCatalogMediaCountsAsync(dbPath, vaultInfo)).toEqual({
      verifiedPhotoCount: 3,
      verifiedVideoCount: 2,
      verifiedDocumentCount: 1,
      hasOnlyPhotos: false
    })
    expect(await readCatalogMediaCountsAsync(dbPath, null)).toEqual(
      readCatalogMediaCounts(dbPath, null)
    )

    // Fallback when vault has copies that do not match catalog rows
    const fallbackVaultInfo = { vaultId: 'empty-vault', copyCount: 4 }
    expect(await readCatalogMediaCountsAsync(dbPath, fallbackVaultInfo)).toEqual(
      readCatalogMediaCounts(dbPath, fallbackVaultInfo)
    )
  })

  it('cancels cleanly via AbortSignal and releases the file immediately without EBUSY', async () => {
    const dbPath = join(rootDir, 'cancel.db')
    const vaultId = 'vault-cancel'
    createMinimalRestoreDb(dbPath, vaultId, join(rootDir, 'v1'))

    const db = new DatabaseSync(dbPath)
    try {
      db.exec('BEGIN IMMEDIATE;')
      const insert = db.prepare(
        'INSERT INTO video_recovery_records (id, derived_path) VALUES (?, ?)'
      )
      for (let i = 0; i < 60_000; i++) {
        insert.run(`vr-${i}`, `C:\\old\\derived-${i}.mp4`)
      }
      db.exec('COMMIT;')
    } finally {
      db.close()
    }

    const controller = new AbortController()
    const promise = rebindRestoredCatalogSqliteAsync(
      dbPath,
      join(rootDir, 'v2'),
      vaultId,
      controller.signal
    )
    // Abort immediately on next tick while worker is starting/running
    setTimeout(() => controller.abort(), 5)

    await expect(promise).rejects.toMatchObject({ code: 'restore_cancelled' })
    // Must be deletable immediately with no lingering Windows handle / EBUSY
    rmSync(dbPath, { force: true })
    expect(existsSync(dbPath)).toBe(false)
  })

  it('keeps the main-thread event loop responsive during a 60k-row rebind', async () => {
    const dbPath = join(rootDir, 'perf-60k.db')
    const vaultId = 'vault-60k'
    createMinimalRestoreDb(dbPath, vaultId, join(rootDir, 'v1'))

    const db = new DatabaseSync(dbPath)
    try {
      db.exec('BEGIN IMMEDIATE;')
      const insertVr = db.prepare(
        'INSERT INTO video_recovery_records (id, derived_path) VALUES (?, ?)'
      )
      for (let i = 0; i < 60_000; i++) {
        insertVr.run(`vr-${i}`, `C:\\old\\derived-${i}.mp4`)
      }
      db.exec('COMMIT;')
    } finally {
      db.close()
    }

    const histogram = monitorEventLoopDelay({ resolution: 5 })
    histogram.enable()
    try {
      await rebindRestoredCatalogSqliteAsync(dbPath, join(rootDir, 'v2'), vaultId)
    } finally {
      histogram.disable()
    }

    const maxDelayMs = histogram.max / 1e6
    expect(maxDelayMs).toBeLessThan(100)

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const remaining = verifyDb
        .prepare(
          'SELECT COUNT(*) AS cnt FROM video_recovery_records WHERE derived_path IS NOT NULL'
        )
        .get() as { cnt: number }
      expect(remaining.cnt).toBe(0)
    } finally {
      verifyDb.close()
    }
  })

  it('wraps missing worker path resolution errors as BackupRestoreError', async () => {
    const dbPath = join(rootDir, 'missing-worker.db')
    createMinimalRestoreDb(dbPath, 'vault-mw', join(rootDir, 'v1'))

    const spy = vi.spyOn(workerPathModule, 'resolveMainWorkerScriptPath').mockImplementation(() => {
      throw new Error('Packaged backup_restore_rebind_worker.js not found')
    })
    try {
      await expect(
        rebindRestoredCatalogSqliteAsync(dbPath, join(rootDir, 'v2'), 'vault-mw')
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BackupRestoreError &&
          err.code === 'catalog_corrupt' &&
          /not found/i.test(err.message)
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('honors cooperative cancellation flag between SQL steps and closes DB cleanly', () => {
    const dbPath = join(rootDir, 'coop-cancel.db')
    createMinimalRestoreDb(dbPath, 'vault-cc', join(rootDir, 'v1'))

    let checks = 0
    expect(() =>
      rebindCatalogSqliteSync(dbPath, join(rootDir, 'v2'), 'vault-cc', () => {
        checks += 1
        return checks >= 3
      })
    ).toThrow(/cancelled/i)

    // File must be cleanly closed and immediately deletable without EBUSY
    rmSync(dbPath, { force: true })
    expect(existsSync(dbPath)).toBe(false)
  })
})
