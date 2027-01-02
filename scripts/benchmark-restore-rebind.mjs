/**
 * Personal Vault — Batch 5 Section 3B Benchmark
 *
 * Benchmarks synchronous baseline vs off-main-thread worker for backup restore
 * catalog rebinding (`rebindRestoredCatalogSqlite` vs `rebindRestoredCatalogSqliteAsync`)
 * and media count computation at 100,000 and 500,000 catalog entries.
 *
 * Measures:
 * - Wall-clock duration (ms)
 * - Main-thread event loop delay via `monitorEventLoopDelay` (p50, p95, max ms)
 *
 * Saves JSON results to `docs/benchmarks/restore-rebind-batch5.json` and cleans
 * up all temporary files.
 *
 * Run after `npm run build` (uses compiled `out/main/backup_restore_rebind_worker.js`).
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { closeSync, fsyncSync, openSync } from 'node:fs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const WORKER_PATH = join(REPO_ROOT, 'out', 'main', 'backup_restore_rebind_worker.js')
const OUTPUT_PATH = join(REPO_ROOT, 'docs', 'benchmarks', 'restore-rebind-batch5.json')

const JOB_TABLES = [
  'scan_jobs',
  'vault_imports',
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

function normalizeWindowsPath(p) {
  return p.replace(/\//g, '\\').toLowerCase()
}

function createBenchmarkDb(dbPath, vaultId, originalVaultPath, rowCount) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE vaults (
        vault_id TEXT PRIMARY KEY,
        vault_path TEXT NOT NULL,
        normalized_vault_path TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE scan_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE vault_imports (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(vault_id), status TEXT NOT NULL);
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

      CREATE TABLE video_recovery_records (id TEXT PRIMARY KEY, derived_path TEXT);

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
      CREATE INDEX idx_vault_copies_lookup ON vault_copies(vault_id, LOWER(sha256), byte_size);
      CREATE INDEX idx_hash_obs_disc ON hash_observations(discovery_observation_id, is_active);
      CREATE INDEX idx_disc_obs_loc ON discovery_observations(file_location_id, is_current);
    `)

    db.prepare(
      'INSERT INTO vaults (vault_id, vault_path, normalized_vault_path, updated_at_ms) VALUES (?, ?, ?, ?)'
    ).run(vaultId, originalVaultPath, normalizeWindowsPath(originalVaultPath), 1000)

    db.prepare(
      "INSERT INTO scan_jobs (id, status) VALUES ('s1', 'running'), ('s2', 'completed')"
    ).run()
    db.prepare("INSERT INTO vault_imports (id, vault_id, status) VALUES ('vi1', ?, 'running')").run(
      vaultId
    )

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
    const insertVr = db.prepare(
      'INSERT INTO video_recovery_records (id, derived_path) VALUES (?, ?)'
    )

    const batchSize = 10_000
    for (let start = 1; start <= rowCount; start += batchSize) {
      const end = Math.min(rowCount, start + batchSize - 1)
      db.exec('BEGIN IMMEDIATE;')
      for (let i = start; i <= end; i++) {
        const mod = i % 10
        const category = mod < 7 ? 'photo' : mod < 9 ? 'video' : 'document'
        const size = 1024 + (i % 4096)
        const sha = i.toString(16).padStart(64, '0')
        insertLoc.run(i, category, category)
        insertDisc.run(i, i, size)
        insertHash.run(i, i, sha, size)
        insertCopy.run(i, vaultId, sha, size)
        if (mod === 7 || mod === 8) {
          insertVr.run(`vr-${i}`, `C:\\old-profile\\derived-media\\${i}.mp4`)
        }
      }
      db.exec('COMMIT;')
    }
    db.exec('PRAGMA synchronous = FULL;')
  } finally {
    db.close()
  }
}

function rebindSyncBaseline(dbPath, newVaultPath, vaultId) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec('PRAGMA journal_mode = DELETE;')
    db.exec('BEGIN IMMEDIATE;')
    try {
      const res = db
        .prepare(
          'UPDATE vaults SET vault_path = ?, normalized_vault_path = ?, updated_at_ms = ? WHERE vault_id = ?'
        )
        .run(newVaultPath, normalizeWindowsPath(newVaultPath), Date.now(), vaultId)
      if (res.changes !== 1) throw new Error(`Expected 1 vault row, got ${res.changes}`)

      const existingTables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table';")
          .all()
          .map((r) => r.name)
      )
      for (const table of JOB_TABLES) {
        if (existingTables.has(table)) {
          db.prepare(
            `UPDATE ${table} SET status = 'interrupted' WHERE status IN ('running', 'paused')`
          ).run()
        }
      }
      if (existingTables.has('video_recovery_records')) {
        db.prepare(
          'UPDATE video_recovery_records SET derived_path = NULL WHERE derived_path IS NOT NULL'
        ).run()
      }
      db.exec('COMMIT;')
    } catch (err) {
      db.exec('ROLLBACK;')
      throw err
    }
    const integrity = db.prepare('PRAGMA integrity_check;').get()
    if (!integrity || integrity.integrity_check !== 'ok') {
      throw new Error('integrity_check failed')
    }
    const fkRows = db.prepare('PRAGMA foreign_key_check;').all()
    if (fkRows.length > 0) {
      throw new Error('foreign_key_check failed')
    }
  } finally {
    db.close()
  }
  const fd = openSync(dbPath, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function runWorkerRequest(request) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(WORKER_PATH)
    let settled = false
    worker.on('message', (msg) => {
      if (settled) return
      settled = true
      if (msg.ok) resolvePromise(msg)
      else rejectPromise(new Error(msg.message))
    })
    worker.on('error', (err) => {
      if (settled) return
      settled = true
      rejectPromise(err)
    })
    worker.on('exit', (code) => {
      if (settled) return
      settled = true
      rejectPromise(new Error(`Worker exited unexpectedly with code ${code}`))
    })
    worker.postMessage(request)
  })
}

async function measureEventLoop(fn) {
  const h = monitorEventLoopDelay({ resolution: 1 })
  h.enable()
  const t0 = performance.now()
  let result
  try {
    // Allow one timer tick before sync work to establish baseline sample
    await new Promise((r) => setImmediate(r))
    result = await fn()
    await new Promise((r) => setImmediate(r))
  } finally {
    h.disable()
  }
  const wallMs = Number((performance.now() - t0).toFixed(2))
  return {
    result,
    wallMs,
    eventLoopDelayMs: {
      p50: Number((h.percentile(50) / 1e6).toFixed(2)),
      p95: Number((h.percentile(95) / 1e6).toFixed(2)),
      max: Number((h.max / 1e6).toFixed(2))
    }
  }
}

async function measureSyncBlock(fn) {
  // For synchronous main-thread execution, the single event loop turn itself is blocked
  // for `wallMs`; monitorEventLoopDelay records the stall on the next tick after return.
  const h = monitorEventLoopDelay({ resolution: 1 })
  h.enable()
  const t0 = performance.now()
  try {
    await new Promise((r) => setImmediate(r))
    const syncStart = performance.now()
    fn()
    const syncBlockMs = performance.now() - syncStart
    await new Promise((r) => setImmediate(r))
    h.disable()
    return {
      wallMs: Number((performance.now() - t0).toFixed(2)),
      syncBlockMs: Number(syncBlockMs.toFixed(2)),
      eventLoopDelayMs: {
        p50: Number((h.percentile(50) / 1e6).toFixed(2)),
        p95: Number((h.percentile(95) / 1e6).toFixed(2)),
        max: Number(Math.max(h.max / 1e6, syncBlockMs).toFixed(2))
      }
    }
  } finally {
    h.disable()
  }
}

async function main() {
  if (!existsSync(WORKER_PATH)) {
    throw new Error(
      `Compiled worker not found at ${WORKER_PATH}. Run "npm run build" before benchmarking.`
    )
  }

  const rootDir = mkdtempSync(join(tmpdir(), 'pv-bench-restore-rebind-'))
  const results = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    workerScript: 'out/main/backup_restore_rebind_worker.js',
    scales: []
  }

  try {
    for (const rowCount of [100_000, 500_000]) {
      const vaultId = `bench-vault-${rowCount}`
      const seedDb = join(rootDir, `seed-${rowCount}.db`)
      const syncDb = join(rootDir, `sync-${rowCount}.db`)
      const asyncDb = join(rootDir, `async-${rowCount}.db`)
      const oldVault = join(rootDir, `old-vault-${rowCount}`)
      const newVault = join(rootDir, `new-vault-${rowCount}`)

      console.log(`Generating ${rowCount.toLocaleString()} row SQLite catalog...`)
      createBenchmarkDb(seedDb, vaultId, oldVault, rowCount)
      copyFileSync(seedDb, syncDb)
      copyFileSync(seedDb, asyncDb)

      console.log(`Running sync baseline rebind (${rowCount.toLocaleString()} rows)...`)
      const syncMetrics = await measureSyncBlock(() => {
        rebindSyncBaseline(syncDb, newVault, vaultId)
      })

      console.log(`Running async worker rebind (${rowCount.toLocaleString()} rows)...`)
      const asyncMetrics = await measureEventLoop(async () => {
        await runWorkerRequest({
          action: 'rebind',
          stagedDbPath: asyncDb,
          canonicalTargetVaultDir: newVault,
          expectedVaultId: vaultId
        })
      })

      console.log(`Running async worker count (${rowCount.toLocaleString()} rows)...`)
      const countMetrics = await measureEventLoop(async () => {
        return runWorkerRequest({
          action: 'count',
          dbPath: asyncDb,
          vaultInfo: { vaultId, copyCount: rowCount }
        })
      })

      const entry = {
        rowCount,
        sync: {
          wallMs: syncMetrics.wallMs,
          syncBlockMs: syncMetrics.syncBlockMs,
          eventLoopDelayMs: syncMetrics.eventLoopDelayMs
        },
        asyncWorker: {
          wallMs: asyncMetrics.wallMs,
          eventLoopDelayMs: asyncMetrics.eventLoopDelayMs
        },
        asyncWorkerCount: {
          wallMs: countMetrics.wallMs,
          eventLoopDelayMs: countMetrics.eventLoopDelayMs,
          counts: countMetrics.result.counts
        }
      }
      results.scales.push(entry)
      console.log(JSON.stringify(entry, null, 2))

      rmSync(seedDb, { force: true })
      rmSync(syncDb, { force: true })
      rmSync(asyncDb, { force: true })
    }

    mkdirSync(dirname(OUTPUT_PATH), { recursive: true })
    writeFileSync(OUTPUT_PATH, `${JSON.stringify(results, null, 2)}\n`, 'utf8')
    console.log(`Saved benchmark results to ${OUTPUT_PATH}`)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
