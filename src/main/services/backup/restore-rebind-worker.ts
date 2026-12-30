/**
 * Personal Vault — Batch 5 Section 3B: Off-Main Restore Catalog Rebind & Count Worker
 *
 * Moves synchronous large-catalog SQLite operations during restore/verify
 * (`rebindRestoredCatalogSqlite` and `readCatalogMediaCounts`) off the Electron
 * main thread onto a dedicated Node worker thread.
 *
 * Supports two actions via `parentPort`:
 * - `rebind`: updates `vaults`, marks running/paused job tables `interrupted`,
 *   clears stale `video_recovery_records.derived_path`, runs `PRAGMA integrity_check`
 *   and `PRAGMA foreign_key_check`, closes `db` in `finally`, and `fsync`s the
 *   database file strictly BEFORE posting the success message.
 * - `count`: opens the catalog read-only and computes media counts for progress
 *   unit selection, closing `db` in `finally`.
 */

import { closeSync, fsyncSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort } from 'node:worker_threads'
import { normalizePathForLookup } from '../catalog/path-normalization'

export const JOB_TABLES_WITH_INTERRUPTED_STATUS = [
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
] as const

export interface RestoreRebindVaultInfo {
  readonly vaultId: string
  readonly copyCount: number
}

export interface CatalogMediaCounts {
  readonly verifiedPhotoCount: number
  readonly verifiedVideoCount: number
  readonly verifiedDocumentCount: number
  readonly hasOnlyPhotos: boolean
}

export type RestoreRebindWorkerRequest =
  | {
      readonly action: 'rebind'
      readonly stagedDbPath: string
      readonly canonicalTargetVaultDir: string | null
      readonly expectedVaultId: string | null
    }
  | {
      readonly action: 'count'
      readonly dbPath: string
      readonly vaultInfo: RestoreRebindVaultInfo | null
    }
  | {
      readonly action: 'cancel'
    }

export type RestoreRebindWorkerResponse =
  | { readonly ok: true; readonly action: 'rebind' }
  | { readonly ok: true; readonly action: 'count'; readonly counts: CatalogMediaCounts }
  | {
      readonly ok: false
      readonly action: 'rebind' | 'count' | 'unknown'
      readonly code: 'catalog_corrupt' | 'worker_error' | 'restore_cancelled'
      readonly message: string
    }

export class RestoreCatalogCorruptError extends Error {
  public readonly code = 'catalog_corrupt' as const

  public constructor(message: string) {
    super(message)
    this.name = 'RestoreCatalogCorruptError'
  }
}

class RestoreRebindCancelledError extends Error {
  public readonly code = 'restore_cancelled' as const

  public constructor(message = 'Restore operation cancelled') {
    super(message)
    this.name = 'RestoreRebindCancelledError'
  }
}

function assertNotCancelled(isCancelled?: () => boolean): void {
  if (isCancelled?.()) {
    throw new RestoreRebindCancelledError()
  }
}

function fsyncExistingFile(filePath: string): void {
  const fd = openSync(filePath, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function rebindCatalogSqliteSync(
  stagedDbPath: string,
  canonicalTargetVaultDir: string | null,
  expectedVaultId: string | null,
  isCancelled?: () => boolean
): void {
  assertNotCancelled(isCancelled)
  let db: DatabaseSync | null = null
  let hadPrimaryError = false
  let closeError: unknown = null
  let hasCloseError = false
  try {
    db = new DatabaseSync(stagedDbPath)
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec('PRAGMA journal_mode = DELETE;')
    assertNotCancelled(isCancelled)
    db.exec('BEGIN IMMEDIATE;')
    try {
      const now = Date.now()
      if (canonicalTargetVaultDir !== null && expectedVaultId !== null) {
        assertNotCancelled(isCancelled)
        const res = db
          .prepare(
            `UPDATE vaults
             SET vault_path = ?, normalized_vault_path = ?, updated_at_ms = ?
             WHERE vault_id = ?`
          )
          .run(
            canonicalTargetVaultDir,
            normalizePathForLookup(canonicalTargetVaultDir),
            now,
            expectedVaultId
          )
        if (res.changes !== 1) {
          throw new RestoreCatalogCorruptError(
            `Expected 1 vault row for vault_id "${expectedVaultId}", updated ${res.changes}`
          )
        }
      }

      assertNotCancelled(isCancelled)
      const existingTables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as Array<{
            name: string
          }>
        ).map((r) => r.name)
      )

      for (const table of JOB_TABLES_WITH_INTERRUPTED_STATUS) {
        assertNotCancelled(isCancelled)
        if (existingTables.has(table)) {
          db.prepare(
            `UPDATE ${table} SET status = 'interrupted' WHERE status IN ('running', 'paused')`
          ).run()
        }
      }

      // Derived media cache (`derived-media/`) is regenerable and intentionally excluded
      // from backup snapshots. Clear stale original-environment paths so restored records
      // never silently point to inaccessible profile directories.
      assertNotCancelled(isCancelled)
      if (existingTables.has('video_recovery_records')) {
        db.prepare(
          `UPDATE video_recovery_records
           SET derived_path = NULL
           WHERE derived_path IS NOT NULL`
        ).run()
      }

      assertNotCancelled(isCancelled)
      db.exec('COMMIT;')
    } catch (err) {
      try {
        db.exec('ROLLBACK;')
      } catch {
        // preserve primary transaction error
      }
      throw err
    }

    assertNotCancelled(isCancelled)
    const integrity = db.prepare('PRAGMA integrity_check;').get() as
      { integrity_check?: string } | undefined
    if (!integrity || integrity.integrity_check !== 'ok') {
      throw new RestoreCatalogCorruptError(
        `Rebound SQLite catalog failed post-rebind integrity_check: ${String(integrity?.integrity_check)}`
      )
    }
    assertNotCancelled(isCancelled)
    const fkRows = db.prepare('PRAGMA foreign_key_check;').all()
    if (fkRows.length > 0) {
      throw new RestoreCatalogCorruptError(
        `Rebound SQLite catalog failed post-rebind foreign_key_check (${fkRows.length} violation(s))`
      )
    }
  } catch (err) {
    hadPrimaryError = true
    throw err
  } finally {
    if (db) {
      try {
        db.close()
      } catch (closeErr) {
        if (!hadPrimaryError) {
          closeError = closeErr
          hasCloseError = true
        }
      }
    }
  }
  if (hasCloseError) {
    throw closeError
  }
  assertNotCancelled(isCancelled)
  fsyncExistingFile(stagedDbPath)
}

export function readCatalogMediaCountsSync(
  dbPath: string,
  vaultInfo: RestoreRebindVaultInfo | null,
  isCancelled?: () => boolean
): CatalogMediaCounts {
  assertNotCancelled(isCancelled)
  if (!vaultInfo) {
    return {
      verifiedPhotoCount: 0,
      verifiedVideoCount: 0,
      verifiedDocumentCount: 0,
      hasOnlyPhotos: false
    }
  }
  let db: DatabaseSync | null = null
  let hadPrimaryError = false
  let closeError: unknown = null
  let hasCloseError = false
  let result: CatalogMediaCounts | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    assertNotCancelled(isCancelled)
    const rows = db
      .prepare(
        `SELECT COALESCE(fl.media_kind, fl.category) AS media_kind, COUNT(*) AS cnt
         FROM file_locations fl
         JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
         JOIN hash_observations h
           ON h.discovery_observation_id = d.id
          AND h.is_active = 1
          AND h.observed_byte_size = d.byte_size
         WHERE EXISTS (
           SELECT 1 FROM vault_copies vc
           WHERE vc.vault_id = ?
             AND LOWER(vc.sha256) = LOWER(h.sha256)
             AND vc.byte_size = d.byte_size
         )
         GROUP BY COALESCE(fl.media_kind, fl.category)`
      )
      .all(vaultInfo.vaultId) as Array<{ media_kind: string; cnt: number }>

    assertNotCancelled(isCancelled)
    let photoCount = 0
    let videoCount = 0
    let documentCount = 0
    for (const row of rows) {
      const n = Number(row.cnt ?? 0)
      if (row.media_kind === 'video') videoCount += n
      else if (row.media_kind === 'document') documentCount += n
      else photoCount += n
    }
    if (photoCount + videoCount + documentCount === 0 && vaultInfo.copyCount > 0) {
      result = {
        verifiedPhotoCount: vaultInfo.copyCount,
        verifiedVideoCount: 0,
        verifiedDocumentCount: 0,
        hasOnlyPhotos: false
      }
    } else {
      result = {
        verifiedPhotoCount: photoCount,
        verifiedVideoCount: videoCount,
        verifiedDocumentCount: documentCount,
        hasOnlyPhotos: photoCount > 0 && videoCount === 0 && documentCount === 0
      }
    }
  } catch (err) {
    hadPrimaryError = true
    if (err instanceof RestoreRebindCancelledError) {
      throw err
    }
    result = {
      verifiedPhotoCount: vaultInfo.copyCount,
      verifiedVideoCount: 0,
      verifiedDocumentCount: 0,
      hasOnlyPhotos: false
    }
  } finally {
    if (db) {
      try {
        db.close()
      } catch (closeErr) {
        if (!hadPrimaryError) {
          closeError = closeErr
          hasCloseError = true
        }
      }
    }
  }
  if (hasCloseError) {
    throw closeError
  }
  return result!
}

if (!isMainThread && parentPort) {
  const port = parentPort
  let cancelRequested = false
  let requestHandled = false
  const isCancelled = (): boolean => cancelRequested

  port.on('message', (req: RestoreRebindWorkerRequest | undefined) => {
    if (req && typeof req === 'object' && 'action' in req && req.action === 'cancel') {
      cancelRequested = true
      return
    }
    if (requestHandled) {
      return
    }
    requestHandled = true

    try {
      if (!req || typeof req !== 'object' || !('action' in req)) {
        port.postMessage({
          ok: false,
          action: 'unknown',
          code: 'worker_error',
          message: 'Invalid restore rebind worker request'
        } satisfies RestoreRebindWorkerResponse)
        return
      }

      if (req.action === 'rebind') {
        try {
          rebindCatalogSqliteSync(
            req.stagedDbPath,
            req.canonicalTargetVaultDir,
            req.expectedVaultId,
            isCancelled
          )
          port.postMessage({
            ok: true,
            action: 'rebind'
          } satisfies RestoreRebindWorkerResponse)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          port.postMessage({
            ok: false,
            action: 'rebind',
            code:
              err instanceof RestoreRebindCancelledError ? 'restore_cancelled' : 'catalog_corrupt',
            message
          } satisfies RestoreRebindWorkerResponse)
        }
        return
      }

      if (req.action === 'count') {
        try {
          const counts = readCatalogMediaCountsSync(req.dbPath, req.vaultInfo, isCancelled)
          port.postMessage({
            ok: true,
            action: 'count',
            counts
          } satisfies RestoreRebindWorkerResponse)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          port.postMessage({
            ok: false,
            action: 'count',
            code: err instanceof RestoreRebindCancelledError ? 'restore_cancelled' : 'worker_error',
            message
          } satisfies RestoreRebindWorkerResponse)
        }
        return
      }

      port.postMessage({
        ok: false,
        action: 'unknown',
        code: 'worker_error',
        message: `Unknown restore rebind worker action: ${String((req as { action?: unknown }).action)}`
      } satisfies RestoreRebindWorkerResponse)
    } finally {
      port.close()
    }
  })
}
