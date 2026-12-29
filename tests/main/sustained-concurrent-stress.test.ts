// @vitest-environment node
/**
 * Genuine Wall-Clock Sustained Concurrent Stress Campaign (Batch 4, Part J)
 *
 * Opt-in via PV_RUN_SUSTAINED_STRESS=1 (invoked by `npm run stress:sustained`).
 * Never fakes elapsed time: runs real interleaved workloads for the requested
 * wall-clock minutes, followed by a real idle recovery period.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import {
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { ThumbnailDiskCache } from '../../src/main/services/thumbnails/cache'
import { copyAndVerifyFileToVault } from '../../src/main/services/vault/copier'
import { initializeVault } from '../../src/main/services/vault/identity'

const shouldRun = process.env.PV_RUN_SUSTAINED_STRESS === '1'

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath))
}

function fileSizeSafe(p: string): number {
  try {
    return existsSync(p) ? statSync(p).size : 0
  } catch {
    return 0
  }
}

describe.skipIf(!shouldRun)('Sustained Concurrent Stress Campaign (Batch 4, Part J)', () => {
  it('runs mixed concurrent workloads for the full wall-clock duration + idle recovery and preserves all invariants', async () => {
    const durationMin = Number(process.env.PV_SUSTAINED_DURATION_MIN ?? 2)
    const idleMin = Number(process.env.PV_SUSTAINED_IDLE_MIN ?? 0.5)
    const intervalSec = Number(process.env.PV_SUSTAINED_INTERVAL_SEC ?? 60)
    const outputDir =
      process.env.PV_SUSTAINED_OUTPUT_DIR ?? mkdtempSync(join(tmpdir(), 'pv-sus-out-'))
    const keepWorkdir = process.env.PV_SUSTAINED_KEEP_WORKDIR === '1'

    mkdirSync(outputDir, { recursive: true })
    const runId = randomUUID().slice(0, 8)
    const telemetryPath = join(outputDir, 'telemetry.jsonl')
    const summaryPath = join(outputDir, 'summary.json')
    writeFileSync(telemetryPath, '', 'utf8')

    const workDir = mkdtempSync(join(tmpdir(), 'pv-sustained-work-'))
    const sourceDir = join(workDir, 'sources')
    const vaultDir = join(workDir, 'vault')
    const backupDir = join(workDir, 'backup-repo')
    const userDataDir = join(workDir, 'profile')
    const annotationsDir = join(userDataDir, 'annotations')
    const catalogPath = join(userDataDir, 'vault-catalog.db')
    const recoverySecret = 'sustained-stress-isolated-secret-2026'

    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(vaultDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })

    const originalManifest = new Map<string, { sha256: string; size: number; mtimeMs: number }>()
    let fileSeq = 0
    const counts = {
      filesAdded: 0,
      duplicatesAdded: 0,
      imports: 0,
      queries: 0,
      documentQueries: 0,
      thumbnailOps: 0,
      backups: 0,
      verifications: 0,
      restores: 0,
      cancellations: 0,
      restarts: 0,
      walCheckpoints: 0,
      errors: 0
    }
    const errorSamples: string[] = []
    let latestSnapshotId: string | null = null
    let lastCpu = process.cpuUsage()
    let lastCpuWall = performance.now()
    const loopHist = monitorEventLoopDelay({ resolution: 10 })
    loopHist.enable()

    const writeTelemetry = (
      phase: 'baseline' | 'active' | 'mid_idle' | 'idle_recovery' | 'final'
    ): void => {
      const nowWall = performance.now()
      const cpuDelta = process.cpuUsage(lastCpu)
      const wallMs = Math.max(1, nowWall - lastCpuWall)
      const cpuPct = Number((((cpuDelta.user + cpuDelta.system) / 1000 / wallMs) * 100).toFixed(1))
      lastCpu = process.cpuUsage()
      lastCpuWall = nowWall
      const mem = process.memoryUsage()
      const rec = {
        runId,
        tsIso: new Date().toISOString(),
        elapsedSec: Math.round((nowWall - campaignStart) / 1000),
        phase,
        rssMB: Number((mem.rss / 1024 ** 2).toFixed(1)),
        heapUsedMB: Number((mem.heapUsed / 1024 ** 2).toFixed(1)),
        externalMB: Number((mem.external / 1024 ** 2).toFixed(1)),
        cpuPct,
        dbSizeMB: Number((fileSizeSafe(catalogPath) / 1024 ** 2).toFixed(2)),
        walSizeMB: Number((fileSizeSafe(`${catalogPath}-wal`) / 1024 ** 2).toFixed(2)),
        eventLoopDelayMs: {
          p50: Number((loopHist.percentile(50) / 1e6).toFixed(2)),
          p95: Number((loopHist.percentile(95) / 1e6).toFixed(2)),
          p99: Number((loopHist.percentile(99) / 1e6).toFixed(2)),
          max: Number((loopHist.max / 1e6).toFixed(2))
        },
        counts: { ...counts },
        activeFiles: originalManifest.size
      }
      appendFileSync(telemetryPath, `${JSON.stringify(rec)}\n`, 'utf8')
      loopHist.reset()
    }

    const campaignStart = performance.now()
    const activeEnd = campaignStart + durationMin * 60_000
    const idleEnd = activeEnd + idleMin * 60_000
    const midIdleTargetMs = durationMin >= 20 ? campaignStart + (durationMin * 60_000) / 2 : -1
    let midIdleCompleted = false

    const thumbCacheDir = join(userDataDir, 'thumbnails')
    const thumbCache = new ThumbnailDiskCache({
      cacheDir: thumbCacheDir,
      maxSizeBytes: 512 * 1024,
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    let lastPhotoBuf: Buffer | null = null

    let journal = new AnnotationJournal({
      storageDir: annotationsDir,
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    await journal.initialize()
    let catalog = CatalogDatabase.open({ catalogPath, journal })
    const vault = initializeVault({
      vaultPath: vaultDir,
      vaultName: 'Sustained Stress Vault'
    })
    catalog.registerVault({
      vaultId: vault.vaultId,
      vaultPath: vaultDir,
      name: vault.vaultName,
      createdAtMs: vault.createdAtMs
    })

    const minimalPdf = (id: number): Buffer =>
      Buffer.from(
        `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >> endobj\n% pv-stress-${id}\n%%EOF\n`,
        'utf8'
      )

    const seedBatch = async (batchSize: number): Promise<void> => {
      const batch: Array<{
        originalPath: string
        fileName: string
        extension: string
        category: 'photo' | 'document'
        byteSize: number
        birthtimeMs: number
        mtimeMs: number
        discoveredAtMs: number
        sha256: string
        thumbBuf?: Buffer
      }> = []
      const now = Date.now()
      for (let i = 0; i < batchSize; i++) {
        fileSeq += 1
        const mod = fileSeq % 10
        const isDuplicate = mod === 9 && lastPhotoBuf !== null
        const isPdf = !isDuplicate && mod === 8
        const isTxt = !isDuplicate && mod === 4
        const isPng = !isDuplicate && mod === 6
        const isUnicode = !isDuplicate && mod === 3
        const ext = isDuplicate ? '.jpg' : isPdf ? '.pdf' : isTxt ? '.txt' : isPng ? '.png' : '.jpg'
        const category: 'photo' | 'document' = isPdf || isTxt ? 'document' : 'photo'
        const prefix = isUnicode ? 'café_写真_' : 'stress_'
        const fileName = `${prefix}${String(fileSeq).padStart(6, '0')}${ext}`
        const originalPath = join(sourceDir, fileName)
        let buf: Buffer
        let thumbBuf: Buffer | undefined
        if (isDuplicate && lastPhotoBuf) {
          buf = lastPhotoBuf
          counts.duplicatesAdded += 1
        } else if (isPdf) {
          buf = minimalPdf(fileSeq)
        } else if (isTxt) {
          buf = Buffer.from(
            `Personal Vault sustained stress document #${fileSeq} token=${randomBytes(16).toString('hex')}\n`,
            'utf8'
          )
        } else if (isPng) {
          const r = (fileSeq * 41) % 256
          const g = (fileSeq * 79) % 256
          const b = (fileSeq * 113) % 256
          buf = await sharp({
            create: { width: 160, height: 120, channels: 3, background: { r, g, b } }
          })
            .png()
            .toBuffer()
          thumbBuf = await sharp(buf).resize(64, 48).webp({ quality: 75 }).toBuffer()
        } else {
          const r = (fileSeq * 37) % 256
          const g = (fileSeq * 73) % 256
          const b = (fileSeq * 109) % 256
          buf = await sharp({
            create: { width: 160, height: 120, channels: 3, background: { r, g, b } }
          })
            .jpeg({ quality: 82 })
            .toBuffer()
          lastPhotoBuf = buf
          thumbBuf = await sharp(buf).resize(64, 48).webp({ quality: 75 }).toBuffer()
        }
        writeFileSync(originalPath, buf)
        const st = statSync(originalPath)
        const sha = sha256Buffer(buf)
        originalManifest.set(originalPath, {
          sha256: sha,
          size: st.size,
          mtimeMs: st.mtimeMs
        })
        batch.push({
          originalPath,
          fileName,
          extension: ext,
          category,
          byteSize: st.size,
          birthtimeMs: st.birthtimeMs,
          mtimeMs: st.mtimeMs,
          discoveredAtMs: now,
          sha256: sha,
          thumbBuf
        })
      }
      catalog.persistDiscoveryBatch(sourceDir, batch)
      catalog.recordHashObservationsBatch(
        batch.map((b) => ({
          originalPath: b.originalPath,
          sha256: b.sha256,
          observedByteSize: b.byteSize,
          observedMtimeMs: b.mtimeMs,
          hashedAtMs: now
        }))
      )
      for (const b of batch) {
        if (b.thumbBuf) {
          await thumbCache.put(b.sha256, b.thumbBuf)
          await thumbCache.get(b.sha256)
          counts.thumbnailOps += 2
        }
        const loc = catalog.getFileLocationByPath(b.originalPath)
        if (!loc) continue
        const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]
        if (!hashObs) continue
        const res = await copyAndVerifyFileToVault({
          vaultId: vault.vaultId,
          vaultPath: vaultDir,
          importJobId: `sus-imp-${fileSeq}`,
          source: {
            fileLocationId: loc.id,
            discoveryObservationId: loc.discoveryObservationId,
            originalPath: b.originalPath,
            fileName: b.fileName,
            extension: b.extension,
            category: b.category,
            recordedFacts: {
              byteSize: b.byteSize,
              filesystemBirthtimeMs: b.birthtimeMs,
              filesystemMtimeMs: b.mtimeMs,
              firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
              lastSeenAtMs: loc.lastSeenAtMs,
              hashObservationId: hashObs.id,
              hashVerifiedAtMs: hashObs.hashedAtMs
            },
            inferredMetadata: { inferredCaptureTimeMs: null },
            reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
            expectedSha256: b.sha256,
            expectedByteSize: b.byteSize
          }
        })
        if (res.status === 'success') {
          catalog.recordVaultCopy({
            vaultId: vault.vaultId,
            sha256: res.sha256,
            byteSize: res.byteSize,
            relativePath: res.relativePath,
            manifestRelativePath: res.manifestRelativePath,
            verifiedAtMs: Date.now()
          })
          counts.imports += 1
        }
      }
      counts.filesAdded += batch.length
    }

    try {
      writeTelemetry('baseline')
      // Seed initial library (40 files) + baseline backup
      await seedBatch(40)
      writeTelemetry('active')
      let lastSnapshotAt = performance.now()

      let cycle = 0
      while (performance.now() < activeEnd) {
        cycle += 1
        // Genuine mid-campaign idle period followed by renewed active work
        if (!midIdleCompleted && midIdleTargetMs > 0 && performance.now() >= midIdleTargetMs) {
          midIdleCompleted = true
          writeTelemetry('mid_idle')
          const pauseEnd = Math.min(activeEnd, performance.now() + 2 * 60_000)
          while (performance.now() < pauseEnd) {
            await new Promise((r) =>
              setTimeout(
                r,
                Math.min(intervalSec * 1000, Math.max(250, pauseEnd - performance.now()))
              )
            )
            writeTelemetry('mid_idle')
          }
          lastSnapshotAt = performance.now()
          if (performance.now() >= activeEnd) break
        }
        try {
          // A. Periodically ingest new files (keep total disk bounded cleanly to <= ~250 files)
          if (originalManifest.size < 250 && (cycle === 1 || cycle % 4 === 0)) {
            await seedBatch(10)
          }

          // B. Gallery, document & search queries (pagination, sorting, counts)
          for (let q = 0; q < 15; q++) {
            const page = catalog.queryFileLocations({
              limit: 24,
              offset: (q * 12) % Math.max(1, originalManifest.size),
              orderBy: q % 2 === 0 ? 'added_desc' : 'capture_desc'
            })
            expect(page.totalCount).toBeGreaterThan(0)
            counts.queries += 1
          }
          const docsPage = catalog.getDocumentsPage({ offset: 0, limit: 24 })
          expect(docsPage.totalCount).toBeGreaterThan(0)
          counts.documentQueries += 1

          // C. Incremental encrypted backup + verification
          const tsPart = new Date().toISOString().replace(/[:.]/g, '-')
          const snapId = `${tsPart}_${randomBytes(4).toString('hex')}`
          await journal.drainPendingWrites()
          catalog.close()

          const bkp = await runLocalBackup({
            jobId: `sus-bkp-${cycle}`,
            snapshotId: snapId,
            backupRepoDir: backupDir,
            catalogPath,
            annotationsDir,
            userDataDir,
            sourceRoots: [sourceDir],
            vaultRoots: [vaultDir],
            appVersion: '0.1.4',
            encryptionMode: 'aes-256-gcm-v1',
            recoverySecret
          })
          expect(bkp.totalObjectCount).toBeGreaterThan(0)
          latestSnapshotId = snapId
          counts.backups += 1

          // Verify latest backup
          const ver = await verifyRecoveryPoint({
            backupRepoDir: backupDir,
            snapshotId: snapId,
            recoverySecret
          })
          expect(ver.verifiedFileCount).toBeGreaterThan(0)
          counts.verifications += 1

          // D. Periodic isolated restore & cancellation test
          if (cycle % 2 === 1) {
            const isoRoot = mkdtempSync(join(tmpdir(), 'pv-sus-rst-'))
            try {
              const isoProf = join(isoRoot, 'profile')
              const isoVault = join(isoRoot, 'vault')
              const rst = await restoreRecoveryPointToIsolatedProfile({
                backupRepoDir: backupDir,
                snapshotId: snapId,
                targetProfileDir: isoProf,
                targetVaultDir: isoVault,
                activeUserDataDir: userDataDir,
                activeSourceRoots: [sourceDir],
                activeVaultRoots: [vaultDir],
                recoverySecret
              })
              expect(rst.verifiedFileCount).toBeGreaterThan(0)
              counts.restores += 1
            } finally {
              rmSync(isoRoot, { recursive: true, force: true })
            }
          } else {
            const cancelRoot = mkdtempSync(join(tmpdir(), 'pv-sus-cnl-'))
            try {
              const cancelProfile = join(cancelRoot, 'profile')
              const cancelVault = join(cancelRoot, 'vault')
              const ac = new AbortController()
              await expect(
                restoreRecoveryPointToIsolatedProfile({
                  backupRepoDir: backupDir,
                  snapshotId: snapId,
                  targetProfileDir: cancelProfile,
                  targetVaultDir: cancelVault,
                  activeUserDataDir: userDataDir,
                  activeSourceRoots: [sourceDir],
                  activeVaultRoots: [vaultDir],
                  recoverySecret,
                  signal: ac.signal,
                  onProgress: () => {
                    if (!ac.signal.aborted) ac.abort()
                  }
                })
              ).rejects.toThrow(/cancel/i)
              // restoreRecoveryPointToIsolatedProfile cleans up its own marker on cancellation
              expect(existsSync(join(cancelProfile, '.pv-restore-in-progress.json'))).toBe(false)
              expect(existsSync(join(cancelVault, '.pv-restore-in-progress.json'))).toBe(false)
              counts.cancellations += 1
            } finally {
              rmSync(cancelRoot, { recursive: true, force: true })
            }
          }

          // E. Simulated restart (reopen journal + catalog + WAL passive checkpoint)
          journal = new AnnotationJournal({
            storageDir: annotationsDir,
            sourceRoots: () => [sourceDir],
            vaultPath: () => vaultDir
          })
          await journal.initialize()
          catalog = CatalogDatabase.open({ catalogPath, journal })
          try {
            catalog.getRawDb().exec('PRAGMA wal_checkpoint(PASSIVE);')
            counts.walCheckpoints += 1
          } catch {
            // ignore if unsupported
          }
          counts.restarts += 1
        } catch (err) {
          counts.errors += 1
          const msg = err instanceof Error ? err.message : String(err)
          if (errorSamples.length < 10) {
            errorSamples.push(msg)
          }
          console.error(`[stress:sustained] cycle=${cycle} error: ${msg}`)
          if (catalog.isClosed()) {
            journal = new AnnotationJournal({
              storageDir: annotationsDir,
              sourceRoots: () => [sourceDir],
              vaultPath: () => vaultDir
            })
            await journal.initialize()
            catalog = CatalogDatabase.open({ catalogPath, journal })
          }
        }

        if (performance.now() - lastSnapshotAt >= intervalSec * 1000) {
          writeTelemetry('active')
          lastSnapshotAt = performance.now()
        }

        // Keep host machine responsive between heavy cycles
        const sleepMs = Math.min(5_000, Math.max(250, activeEnd - performance.now()))
        if (sleepMs > 0 && performance.now() < activeEnd) {
          await new Promise((r) => setTimeout(r, sleepMs))
        }
      }

      // Idle recovery period (detects retained memory leaks / dangling timers)
      writeTelemetry('idle_recovery')
      while (performance.now() < idleEnd) {
        const waitMs = Math.min(intervalSec * 1000, Math.max(100, idleEnd - performance.now()))
        await new Promise((r) => setTimeout(r, waitMs))
        if (typeof global.gc === 'function') global.gc()
        writeTelemetry('idle_recovery')
      }

      // Final invariants verification
      const integrityRow = catalog.getRawDb().prepare('PRAGMA integrity_check;').get() as {
        integrity_check?: string
      }
      const fkViolations = catalog.getRawDb().prepare('PRAGMA foreign_key_check;').all()
      expect(integrityRow?.integrity_check).toBe('ok')
      expect(fkViolations.length).toBe(0)

      let originalMismatches = 0
      for (const [origPath, expected] of originalManifest.entries()) {
        const st = statSync(origPath)
        if (
          st.size !== expected.size ||
          st.mtimeMs !== expected.mtimeMs ||
          sha256File(origPath) !== expected.sha256
        ) {
          originalMismatches += 1
        }
      }

      writeTelemetry('final')
      const elapsedSec = Math.round((performance.now() - campaignStart) / 1000)
      const summary = {
        runId,
        completedAtIso: new Date().toISOString(),
        requestedActiveMin: durationMin,
        requestedIdleMin: idleMin,
        actualElapsedSec: elapsedSec,
        counts,
        errorSamples,
        originalFilesVerified: originalManifest.size,
        originalMismatches,
        catalogIntegrityOk: integrityRow?.integrity_check === 'ok',
        foreignKeyViolations: fkViolations.length,
        latestSnapshotId,
        telemetryPath
      }
      writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8')
      expect(originalMismatches).toBe(0)
      expect(counts.errors).toBe(0)
      expect(latestSnapshotId).not.toBeNull()
    } finally {
      loopHist.disable()
      try {
        if (!catalog.isClosed()) catalog.close()
      } catch {
        // ignore
      }
      if (!keepWorkdir) {
        rmSync(workDir, { recursive: true, force: true })
      }
    }
  })
})
