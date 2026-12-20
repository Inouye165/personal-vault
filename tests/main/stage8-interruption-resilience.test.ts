// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { DocumentClassificationWorkerRunner } from '../../src/main/services/documents/classification/worker-runner'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

describe('Stage 8 C4: Interruption, Recovery & Resource Resilience', () => {
  it('marks orphaned running backup jobs as interrupted on startup rather than leaving them stuck', () => {
    const dir = makeTempDir('pv-stage8-c4-backup-')
    const dbPath = join(dir, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      db.prepare(
        `INSERT INTO backup_destinations (id, name, kind, target_path, encryption_mode, created_at_ms, updated_at_ms)
         VALUES ('dest-1', 'USB Backup', 'local_fs', ?, 'aes-256-gcm-v1', ?, ?);`
      ).run(join(dir, 'backup-target'), now, now)
      db.prepare(
        `INSERT INTO backup_jobs (id, destination_id, snapshot_id, status, verification_scope, total_object_count, completed_object_count, total_logical_bytes, total_stored_bytes, transferred_bytes, written_chunk_count, reused_chunk_count, created_at_ms, updated_at_ms)
         VALUES ('job-stuck', 'dest-1', 'snap-1', 'running', 'full_readback', 10, 3, 1000, 0, 300, 0, 0, ?, ?);`
      ).run(now, now)
    } finally {
      catalog.close()
    }

    const reopened = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const recovered = reopened.getBackupRepository().markRunningJobsAsInterrupted()
      expect(recovered).toBeGreaterThanOrEqual(1)
      const job = reopened.getBackupRepository().getJob('job-stuck')
      expect(job?.status).toBe('interrupted')
    } finally {
      reopened.close()
    }
  })

  it('rejects opening a corrupt SQLite catalog fixture cleanly without crashing silently', () => {
    const dir = makeTempDir('pv-stage8-c4-corrupt-')
    const dbPath = join(dir, 'vault-catalog.db')
    writeFileSync(dbPath, Buffer.from('NOT_A_VALID_SQLITE_DATABASE_HEADER_XXXXXXXX'))
    expect(() => CatalogDatabase.open({ catalogPath: dbPath })).toThrow()
  })

  it('shuts down DocumentClassificationWorkerRunner cleanly without leaking timers or throwing', async () => {
    const runner = new DocumentClassificationWorkerRunner({
      idleReleaseMs: 50,
      workerScriptPath: join(tmpdir(), 'nonexistent-worker.js')
    })
    expect(await runner.releaseIdleWorker()).toBe(false)
    await expect(runner.shutdown()).resolves.toBeUndefined()
  })
})
