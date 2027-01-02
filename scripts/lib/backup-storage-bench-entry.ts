/**
 * Controlled Backup Storage Growth Benchmark Entry (compiled on demand by esbuild).
 *
 * Uses the real production CatalogDatabase, VaultImportCoordinator, BackupCoordinator,
 * LocalFsTransport, restoreRecoveryPoint, and compiled out/main/backup_snapshot_worker.js
 * exclusively against disposable tmpdir() workspaces.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { strToU8, zipSync } from 'fflate'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import {
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import { initializeVault } from '../../src/main/services/vault/identity'
import { VaultImportCoordinator } from '../../src/main/services/vault/coordinator'
import { generateRealisticLibrary } from './realistic-library-generator.mjs'

interface TableByteStat {
  readonly name: string
  readonly kind: 'table' | 'index'
  readonly pages: number
  readonly bytes: number
  readonly rowCount?: number
}

interface DbBreakdown {
  readonly fileBytes: number
  readonly walBytes: number
  readonly shmBytes: number
  readonly pageCount: number
  readonly pageSize: number
  readonly freelistCount: number
  readonly freelistBytes: number
  readonly topComponents: readonly TableByteStat[]
  readonly groupedBytes: {
    readonly backupJobUnits: number
    readonly backupJobs: number
    readonly backupDestinationObjects: number
    readonly backupBandwidthLedger: number
    readonly backupSnapshotVerifications: number
    readonly backupDestinations: number
    readonly backupDriveUploadState: number
    readonly backupOther: number
    readonly modelDerived: number
    readonly userCatalog: number
  }
  readonly rowCounts: Record<string, number>
}

interface RepoBreakdown {
  readonly totalPhysicalBytes: number
  readonly objectsBytes: number
  readonly objectsCount: number
  readonly snapshotsBytes: number
  readonly manifestAndMarkerBytes: number
  readonly catalogSnapshotObjectsBytes: number
  readonly payloadAndVaultObjectsBytes: number
  readonly referencedObjectsCount: number
  readonly unreferencedObjectsCount: number
  readonly recoveryPointCount: number
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq === -1) out[arg.slice(2)] = 'true'
    else out[arg.slice(2, eq)] = arg.slice(eq + 1)
  }
  return out
}

function fileBytesSafe(p: string): number {
  try {
    return existsSync(p) ? statSync(p).size : 0
  } catch {
    return 0
  }
}

function dirSizeWalk(root: string): { totalBytes: number; fileCount: number } {
  let totalBytes = 0
  let fileCount = 0
  if (!existsSync(root)) return { totalBytes: 0, fileCount: 0 }
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, ent.name)
      if (ent.isDirectory()) walk(abs)
      else if (ent.isFile()) {
        totalBytes += statSync(abs).size
        fileCount += 1
      }
    }
  }
  walk(root)
  return { totalBytes, fileCount }
}

function freeDiskBytes(dir: string): number {
  let cur = resolve(dir)
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
  }
  const st = statfsSync(cur, { bigint: true })
  return Number(st.bavail * st.bsize)
}

function measureDbBreakdown(dbPath: string): DbBreakdown {
  const fileBytes = fileBytesSafe(dbPath)
  const walBytes = fileBytesSafe(`${dbPath}-wal`)
  const shmBytes = fileBytesSafe(`${dbPath}-shm`)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const pageCount = Number(
      (db.prepare('PRAGMA page_count;').get() as { page_count?: number })?.page_count ?? 0
    )
    const pageSize = Number(
      (db.prepare('PRAGMA page_size;').get() as { page_size?: number })?.page_size ?? 4096
    )
    const freelistCount = Number(
      (db.prepare('PRAGMA freelist_count;').get() as { freelist_count?: number })?.freelist_count ??
        0
    )
    const schemaRows = db
      .prepare(
        `SELECT name, type, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') AND tbl_name IS NOT NULL`
      )
      .all() as Array<{ name: string; type: 'table' | 'index'; tbl_name: string }>
    const tableForIndex = new Map<string, string>()
    for (const r of schemaRows) {
      if (r.type === 'index') tableForIndex.set(r.name, r.tbl_name)
    }

    const dbstatRows = db
      .prepare(
        `SELECT name, COUNT(*) AS pages, SUM(pgsize) AS bytes
         FROM dbstat
         GROUP BY name
         ORDER BY bytes DESC`
      )
      .all() as Array<{ name: string; pages: number; bytes: number }>

    const grouped = {
      backupJobUnits: 0,
      backupJobs: 0,
      backupDestinationObjects: 0,
      backupBandwidthLedger: 0,
      backupSnapshotVerifications: 0,
      backupDestinations: 0,
      backupDriveUploadState: 0,
      backupOther: 0,
      modelDerived: 0,
      userCatalog: 0
    }
    const rowCounts: Record<string, number> = {}
    for (const t of [
      'backup_job_units',
      'backup_jobs',
      'backup_destination_objects',
      'backup_bandwidth_ledger',
      'backup_snapshot_verifications',
      'backup_destinations',
      'backup_drive_upload_state',
      'file_locations',
      'vault_copies',
      'identities',
      'identity_observations'
    ]) {
      try {
        rowCounts[t] = Number(
          (db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c?: number })?.c ?? 0
        )
      } catch {
        rowCounts[t] = 0
      }
    }

    const modelTableRe =
      /embedding|semantic|ocr|classification|identity_embeddings|video_keyframes|photo_features/i
    const topComponents: TableByteStat[] = []
    for (const r of dbstatRows) {
      const ownerTable = tableForIndex.get(r.name) ?? r.name
      const bytes = Number(r.bytes ?? 0)
      if (ownerTable === 'backup_job_units') grouped.backupJobUnits += bytes
      else if (ownerTable === 'backup_jobs') grouped.backupJobs += bytes
      else if (ownerTable === 'backup_destination_objects')
        grouped.backupDestinationObjects += bytes
      else if (ownerTable === 'backup_bandwidth_ledger') grouped.backupBandwidthLedger += bytes
      else if (ownerTable === 'backup_snapshot_verifications')
        grouped.backupSnapshotVerifications += bytes
      else if (ownerTable === 'backup_destinations') grouped.backupDestinations += bytes
      else if (ownerTable === 'backup_drive_upload_state') grouped.backupDriveUploadState += bytes
      else if (ownerTable.startsWith('backup_')) grouped.backupOther += bytes
      else if (modelTableRe.test(ownerTable)) grouped.modelDerived += bytes
      else grouped.userCatalog += bytes

      if (topComponents.length < 15) {
        topComponents.push({
          name: r.name,
          kind: tableForIndex.has(r.name) ? 'index' : 'table',
          pages: Number(r.pages ?? 0),
          bytes,
          ...(r.name in rowCounts ? { rowCount: rowCounts[r.name] } : {})
        })
      }
    }

    return {
      fileBytes,
      walBytes,
      shmBytes,
      pageCount,
      pageSize,
      freelistCount,
      freelistBytes: freelistCount * pageSize,
      topComponents,
      groupedBytes: grouped,
      rowCounts
    }
  } finally {
    db.close()
  }
}

function measureRepoBreakdown(repoDir: string, recoverySecret: string): RepoBreakdown {
  const objDir = join(repoDir, 'objects')
  const snapDir = join(repoDir, 'snapshots')
  const objStats = dirSizeWalk(objDir)
  const snapStats = dirSizeWalk(snapDir)

  const referencedIds = new Set<string>()
  const catalogIds = new Set<string>()
  let recoveryPointCount = 0

  if (existsSync(snapDir)) {
    for (const ent of readdirSync(snapDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const plainManifestPath = join(snapDir, ent.name, 'snapshot.json')
      if (existsSync(plainManifestPath)) {
        try {
          const m = JSON.parse(readFileSync(plainManifestPath, 'utf8'))
          recoveryPointCount += 1
          for (const c of m.catalogFile?.chunks ?? []) {
            referencedIds.add(String(c.objectId).toLowerCase())
            catalogIds.add(String(c.objectId).toLowerCase())
          }
          for (const c of m.annotations?.ownerMarkerFile?.chunks ?? []) {
            referencedIds.add(String(c.objectId).toLowerCase())
          }
          for (const c of m.annotations?.journalFile?.chunks ?? []) {
            referencedIds.add(String(c.objectId).toLowerCase())
          }
          for (const c of m.vault?.identityFile?.chunks ?? []) {
            referencedIds.add(String(c.objectId).toLowerCase())
          }
          for (const vc of m.vault?.copies ?? []) {
            for (const c of vc.payloadFile?.chunks ?? []) {
              referencedIds.add(String(c.objectId).toLowerCase())
            }
            for (const c of vc.manifestFile?.chunks ?? []) {
              referencedIds.add(String(c.objectId).toLowerCase())
            }
          }
        } catch {
          // ignore unreadable manifest
        }
      } else if (existsSync(join(snapDir, ent.name, 'snapshot.pvenc'))) {
        recoveryPointCount += 1
      }
    }
  }

  let catalogSnapshotObjectsBytes = 0
  let payloadAndVaultObjectsBytes = 0
  let unreferencedObjectsCount = 0
  if (existsSync(objDir) && referencedIds.size > 0) {
    const walkObj = (d: string) => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const abs = join(d, ent.name)
        if (ent.isDirectory()) walkObj(abs)
        else if (ent.isFile() && ent.name.endsWith('.pvchunk')) {
          const id = ent.name.slice(0, -'.pvchunk'.length).toLowerCase()
          const sz = statSync(abs).size
          if (!referencedIds.has(id)) unreferencedObjectsCount += 1
          else if (catalogIds.has(id)) catalogSnapshotObjectsBytes += sz
          else payloadAndVaultObjectsBytes += sz
        }
      }
    }
    walkObj(objDir)
  }
  void recoverySecret

  return {
    totalPhysicalBytes: dirSizeWalk(repoDir).totalBytes,
    objectsBytes: objStats.totalBytes,
    objectsCount: objStats.fileCount,
    snapshotsBytes: snapStats.totalBytes,
    manifestAndMarkerBytes: snapStats.totalBytes,
    catalogSnapshotObjectsBytes,
    payloadAndVaultObjectsBytes,
    referencedObjectsCount: referencedIds.size,
    unreferencedObjectsCount,
    recoveryPointCount
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function seedFileRecord(
  catalog: CatalogDatabase,
  sourceRoot: string,
  absPath: string,
  fileName: string,
  payload: Buffer,
  category: 'photo' | 'video' | 'document' = 'photo'
): number {
  writeFileSync(absPath, payload)
  const st = statSync(absPath)
  const sha = sha256Hex(payload)
  catalog.persistDiscoveryBatch(sourceRoot, [
    {
      originalPath: absPath,
      fileName,
      extension: fileName.includes('.')
        ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase()
        : '',
      byteSize: st.size,
      birthtimeMs: Math.round(st.birthtimeMs || st.mtimeMs),
      mtimeMs: Math.round(st.mtimeMs),
      discoveredAtMs: Date.now(),
      category
    }
  ])
  const hashObs = catalog.recordHashObservation({
    originalPath: absPath,
    sha256: sha,
    observedByteSize: st.size,
    observedMtimeMs: Math.round(st.mtimeMs),
    hashedAtMs: Date.now()
  })
  return hashObs.fileLocationId
}

function buildMinimalPdf(label: string): Buffer {
  const safe = label.replace(/[()\\]/g, '')
  const body = `BT /F1 12 Tf 40 720 Td (${safe}) Tj ET`
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(body)} >> stream\n${body}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += o
  }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

async function createBaseFixture(
  repoRoot: string,
  cyclesLabel: string,
  libPreset: 'smoke' | 'rehearsal' | 'physical-1k'
) {
  const workDir = mkdtempSync(join(tmpdir(), `pv-bkp-growth-${cyclesLabel}-`))
  const profileDir = join(workDir, 'profile')
  const sourceDir = join(workDir, 'sources')
  const vaultDir = join(workDir, 'vault')
  const backupDir = join(workDir, 'backups')
  const restoreDir = join(workDir, 'restore')
  const annotationsDir = join(profileDir, 'annotations')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  mkdirSync(restoreDir, { recursive: true })
  mkdirSync(annotationsDir, { recursive: true })

  const lib = await generateRealisticLibrary({
    repoRoot,
    targetDir: sourceDir,
    allowedBaseDir: workDir,
    preset: libPreset
  })
  const dbPath = join(profileDir, 'vault-catalog.db')
  const catalog = CatalogDatabase.open({ catalogPath: dbPath })
  catalog.registerSource(sourceDir)
  const vInit = initializeVault({ vaultPath: vaultDir, vaultName: 'Storage Bench Vault' })
  catalog.registerVault({
    vaultId: vInit.vaultId,
    vaultPath: vaultDir,
    name: vInit.vaultName,
    createdAtMs: vInit.createdAtMs
  })
  catalog.setActiveVault(vaultDir)

  const locIds: number[] = []
  const discoveryItems = []
  const hashItems = []
  const now = Date.now()
  for (const [abs, prev] of lib.originals.entries()) {
    const st = statSync(abs)
    const fileName = abs.slice(abs.lastIndexOf('\\') + 1)
    const lower = fileName.toLowerCase()
    const category: 'photo' | 'document' = /\.(pdf|docx|txt)$/.test(lower) ? 'document' : 'photo'
    discoveryItems.push({
      originalPath: abs,
      fileName,
      extension: lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '',
      byteSize: st.size,
      birthtimeMs: Math.round(st.birthtimeMs || st.mtimeMs),
      mtimeMs: Math.round(st.mtimeMs),
      discoveredAtMs: now,
      category
    })
    hashItems.push({
      originalPath: abs,
      sha256: prev.sha,
      observedByteSize: prev.size,
      observedMtimeMs: Math.round(st.mtimeMs),
      hashedAtMs: now
    })
  }
  for (let i = 0; i < discoveryItems.length; i += 500) {
    catalog.persistDiscoveryBatch(sourceDir, discoveryItems.slice(i, i + 500))
  }
  for (const h of hashItems) {
    locIds.push(catalog.recordHashObservation(h).fileLocationId)
  }

  const importCoord = new VaultImportCoordinator({ catalog })
  await importCoord.startImport({ vaultId: vInit.vaultId, fileLocationIds: locIds })
  await importCoord.waitForCompletion()

  const workerScriptPath = resolve(repoRoot, 'out', 'main', 'backup_snapshot_worker.js')
  const coord = new BackupCoordinator({
    catalog,
    userDataDir: profileDir,
    appVersion: '0.1.4',
    vaultImportCoordinator: importCoord,
    workerScriptPath,
    isPackaged: false
  })
  coord.initialize()
  const dest = coord.configureDestination({
    name: 'Bench Local Repo',
    kind: 'local_fs',
    targetPath: backupDir,
    createDirectory: true,
    encryptionMode: 'none'
  })

  return {
    workDir,
    profileDir,
    sourceDir,
    vaultDir,
    backupDir,
    restoreDir,
    dbPath,
    catalog,
    vaultId: vInit.vaultId,
    importCoord,
    coord,
    destId: dest.id,
    lib,
    cleanup: () => {
      try {
        catalog.close()
      } catch {
        // ignore
      }
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

async function runBackupCycle(
  f: Awaited<ReturnType<typeof createBaseFixture>>
): Promise<{ ms: number; writtenChunks: number; reusedChunks: number; snapshotId: string }> {
  const t0 = performance.now()
  const job = await f.coord.startBackup(f.destId)
  const done =
    (await f.coord.waitForCompletion()) ?? f.catalog.getBackupRepository().getJob(job.id)!
  const ms = Number((performance.now() - t0).toFixed(1))
  if (done.status !== 'completed') {
    throw new Error(`Backup failed: status=${done.status} err=${done.errorMessage}`)
  }
  return {
    ms,
    writtenChunks: done.writtenChunkCount,
    reusedChunks: done.reusedChunkCount,
    snapshotId: done.snapshotId
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = resolve(args['repo-root'] ?? process.cwd())
  const phase = args.phase ?? 'before'
  const repeatedCycles = Number(args.cycles ?? (phase === 'after' ? 120 : 100))
  const outputPath = resolve(
    args.output ?? join(repoRoot, 'docs', 'benchmarks', `backup-storage-${phase}.json`)
  )
  const minFreeBytes = 30 * 1024 * 1024 * 1024
  const maxRepoBytes = 10 * 1024 * 1024 * 1024
  const availBytes = freeDiskBytes(tmpdir())
  if (availBytes < minFreeBytes) {
    throw new Error(
      `Insufficient free disk in tmpdir: ${(availBytes / 1024 ** 3).toFixed(1)} GB < 30 GB required`
    )
  }

  console.log(
    `[bkp-storage-bench] START phase=${phase} cycles=${repeatedCycles} freeGB=${(availBytes / 1024 ** 3).toFixed(1)}`
  )
  const report: Record<string, unknown> = {
    phase,
    generatedAtIso: new Date().toISOString(),
    freeDiskStartGB: Number((availBytes / 1024 ** 3).toFixed(2)),
    scenarios: {}
  }
  const scenarios = report.scenarios as Record<string, unknown>

  // Scenario A: Unchanged library with repeated backups (10 cycles)
  {
    const f = await createBaseFixture(repoRoot, 'A', 'rehearsal')
    try {
      const startDb = measureDbBreakdown(f.dbPath)
      const samples = []
      for (let i = 0; i < 10; i++) {
        samples.push(await runBackupCycle(f))
      }
      const endDb = measureDbBreakdown(f.dbPath)
      const repo = measureRepoBreakdown(f.backupDir, '')
      scenarios.A_unchangedRepeated = {
        cycles: 10,
        startDbBytes: startDb.fileBytes,
        endDbBytes: endDb.fileBytes,
        dbGrowthPerBackupBytes: Math.round((endDb.fileBytes - startDb.fileBytes) / 10),
        endGroupedBytes: endDb.groupedBytes,
        endRowCounts: endDb.rowCounts,
        repo,
        avgMs: Number((samples.reduce((s, r) => s + r.ms, 0) / samples.length).toFixed(1)),
        totalWrittenChunks: samples.reduce((s, r) => s + r.writtenChunks, 0),
        totalReusedChunks: samples.reduce((s, r) => s + r.reusedChunks, 0)
      }
      console.log(
        `[bench A] startDB=${(startDb.fileBytes / 1048576).toFixed(2)}MB endDB=${(endDb.fileBytes / 1048576).toFixed(2)}MB repo=${(repo.totalPhysicalBytes / 1048576).toFixed(2)}MB jobUnitsRows=${endDb.rowCounts.backup_job_units}`
      )
    } finally {
      f.cleanup()
    }
  }

  // Scenario B: Small additions (2 new photos per backup, 10 cycles)
  {
    const f = await createBaseFixture(repoRoot, 'B', 'smoke')
    try {
      const startDb = measureDbBreakdown(f.dbPath)
      const samples = []
      for (let i = 0; i < 10; i++) {
        const added: number[] = []
        for (let j = 0; j < 2; j++) {
          const buf = buildMinimalPdf(`New doc cycle ${i}-${j}`)
          added.push(
            seedFileRecord(
              f.catalog,
              f.sourceDir,
              join(f.sourceDir, `added_${i}_${j}.pdf`),
              `added_${i}_${j}.pdf`,
              buf,
              'document'
            )
          )
        }
        await f.importCoord.startImport({ vaultId: f.vaultId, fileLocationIds: added })
        await f.importCoord.waitForCompletion()
        samples.push(await runBackupCycle(f))
      }
      const endDb = measureDbBreakdown(f.dbPath)
      const repo = measureRepoBreakdown(f.backupDir, '')
      scenarios.B_smallAdditions = {
        cycles: 10,
        startDbBytes: startDb.fileBytes,
        endDbBytes: endDb.fileBytes,
        dbGrowthPerBackupBytes: Math.round((endDb.fileBytes - startDb.fileBytes) / 10),
        repo,
        avgMs: Number((samples.reduce((s, r) => s + r.ms, 0) / samples.length).toFixed(1)),
        totalWrittenChunks: samples.reduce((s, r) => s + r.writtenChunks, 0),
        totalReusedChunks: samples.reduce((s, r) => s + r.reusedChunks, 0)
      }
      console.log(
        `[bench B] endDB=${(endDb.fileBytes / 1048576).toFixed(2)}MB repo=${(repo.totalPhysicalBytes / 1048576).toFixed(2)}MB`
      )
    } finally {
      f.cleanup()
    }
  }

  // Scenario D: Repeated metadata-only changes (10 cycles)
  {
    const f = await createBaseFixture(repoRoot, 'D', 'smoke')
    try {
      const startDb = measureDbBreakdown(f.dbPath)
      const db = f.catalog.getRawDb()
      const firstLoc = db
        .prepare(
          `SELECT fl.id, d.id AS obs_id
             FROM file_locations fl
             JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
             ORDER BY fl.id ASC LIMIT 1`
        )
        .get() as { id: number; obs_id: number }
      const samples = []
      for (let i = 0; i < 10; i++) {
        db.prepare(
          `UPDATE photo_favorites SET is_current = 0 WHERE file_location_id = ? AND is_current = 1`
        ).run(firstLoc.id)
        db.prepare(
          `INSERT INTO photo_favorites (
             file_location_id, discovery_observation_id, is_favorite, is_current, favorited_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, 1, ?, ?)`
        ).run(firstLoc.id, firstLoc.obs_id, i % 2, Date.now() + i, Date.now() + i)
        samples.push(await runBackupCycle(f))
      }
      const endDb = measureDbBreakdown(f.dbPath)
      const repo = measureRepoBreakdown(f.backupDir, '')
      scenarios.D_metadataOnlyChanges = {
        cycles: 10,
        startDbBytes: startDb.fileBytes,
        endDbBytes: endDb.fileBytes,
        repo,
        avgMs: Number((samples.reduce((s, r) => s + r.ms, 0) / samples.length).toFixed(1))
      }
      console.log(
        `[bench D] endDB=${(endDb.fileBytes / 1048576).toFixed(2)}MB repo=${(repo.totalPhysicalBytes / 1048576).toFixed(2)}MB`
      )
    } finally {
      f.cleanup()
    }
  }

  // Scenario H: Repeated-backup long-term growth trend (physical-1k, N cycles, capped at 10 GB)
  {
    const f = await createBaseFixture(repoRoot, 'H', 'physical-1k')
    try {
      const startDb = measureDbBreakdown(f.dbPath)
      const checkpoints: Array<{
        cycle: number
        dbBytes: number
        walBytes: number
        repoBytes: number
        backupJobUnitsRows: number
        backupJobsRows: number
        durationMs: number
      }> = []
      let lastSnapId = ''
      let stoppedEarly = false
      let completedCycles = 0

      for (let c = 1; c <= repeatedCycles; c++) {
        const res = await runBackupCycle(f)
        lastSnapId = res.snapshotId
        completedCycles = c
        if (
          c === 1 ||
          c === 10 ||
          c === 25 ||
          c === 50 ||
          c === 100 ||
          c === 200 ||
          c === 400 ||
          c === repeatedCycles
        ) {
          const curDb = measureDbBreakdown(f.dbPath)
          const curRepo = dirSizeWalk(f.backupDir).totalBytes
          checkpoints.push({
            cycle: c,
            dbBytes: curDb.fileBytes,
            walBytes: curDb.walBytes,
            repoBytes: curRepo,
            backupJobUnitsRows: curDb.rowCounts.backup_job_units ?? 0,
            backupJobsRows: curDb.rowCounts.backup_jobs ?? 0,
            durationMs: res.ms
          })
          console.log(
            `[bench H cycle ${c}/${repeatedCycles}] db=${(curDb.fileBytes / 1048576).toFixed(2)}MB repo=${(curRepo / 1048576).toFixed(2)}MB units=${curDb.rowCounts.backup_job_units} jobs=${curDb.rowCounts.backup_jobs} ms=${res.ms}`
          )
          if (curRepo >= maxRepoBytes) {
            stoppedEarly = true
            break
          }
        }
      }

      const endDb = measureDbBreakdown(f.dbPath)
      const repo = measureRepoBreakdown(f.backupDir, '')
      // Verify restore of latest recovery point
      const rstT0 = performance.now()
      const ver = await verifyRecoveryPoint({
        backupRepoDir: f.backupDir,
        snapshotId: lastSnapId
      })
      const rstDir = join(f.restoreDir, 'verify-latest')
      const rst = await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: f.backupDir,
        snapshotId: lastSnapId,
        targetProfileDir: join(rstDir, 'profile'),
        targetVaultDir: join(rstDir, 'vault')
      })
      const restoreMs = Number((performance.now() - rstT0).toFixed(1))

      scenarios.H_repeatedPhysical1k = {
        requestedCycles: repeatedCycles,
        completedCycles,
        stoppedEarlyAtDiskCap: stoppedEarly,
        startDb,
        endDb,
        dbGrowthPerBackupBytes:
          completedCycles > 0
            ? Math.round((endDb.fileBytes - startDb.fileBytes) / completedCycles)
            : 0,
        repo,
        checkpoints,
        restoreVerifyMs: restoreMs,
        verifiedObjectCount: ver.verifiedObjectCount,
        restoredFileCount: rst.verifiedFileCount
      }
    } finally {
      f.cleanup()
    }
  }

  // Scenario G: 8,000-entry realistic catalog scale (10 backup cycles)
  {
    const f = await createBaseFixture(repoRoot, '8k', 'smoke')
    try {
      const now = Date.now()
      const items8k = []
      for (let i = 0; i < 8000; i++) {
        items8k.push({
          originalPath: join(f.sourceDir, `synth_8k_${i}.jpg`),
          fileName: `synth_8k_${i}.jpg`,
          extension: '.jpg',
          byteSize: 102400,
          birthtimeMs: now,
          mtimeMs: now,
          discoveredAtMs: now,
          category: 'photo' as const
        })
      }
      for (let i = 0; i < items8k.length; i += 500) {
        f.catalog.persistDiscoveryBatch(f.sourceDir, items8k.slice(i, i + 500))
      }
      const startDb = measureDbBreakdown(f.dbPath)
      const samples = []
      for (let i = 0; i < 5; i++) {
        samples.push(await runBackupCycle(f))
      }
      const endDb = measureDbBreakdown(f.dbPath)
      const repo = measureRepoBreakdown(f.backupDir, '')
      scenarios.G_catalog8k = {
        catalogEntries: endDb.rowCounts.file_locations,
        cycles: 5,
        startDbBytes: startDb.fileBytes,
        endDbBytes: endDb.fileBytes,
        dbGrowthPerBackupBytes: Math.round((endDb.fileBytes - startDb.fileBytes) / 5),
        repo,
        avgMs: Number((samples.reduce((s, r) => s + r.ms, 0) / samples.length).toFixed(1))
      }
      console.log(
        `[bench G 8k] rows=${endDb.rowCounts.file_locations} startDB=${(startDb.fileBytes / 1048576).toFixed(2)}MB endDB=${(endDb.fileBytes / 1048576).toFixed(2)}MB repo=${(repo.totalPhysicalBytes / 1048576).toFixed(2)}MB`
      )
    } finally {
      f.cleanup()
    }
  }

  // Silence unused import warning for zipSync if unused
  void strToU8
  void zipSync

  mkdirSync(resolve(outputPath, '..'), { recursive: true })
  writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8')
  console.log(`[bkp-storage-bench] SAVED ${outputPath}`)
}

main().catch((err) => {
  console.error('[bkp-storage-bench] FAILED:', err)
  process.exit(1)
})
