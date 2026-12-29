// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { restoreRecoveryPointToIsolatedProfile } from '../../src/main/services/backup/restore'
import { recoverCatalogFromVaultManifests } from '../../src/main/services/backup/catalog-recovery'
import { copyAndVerifyFileToVault } from '../../src/main/services/vault/copier'
import { initializeVault } from '../../src/main/services/vault/identity'
import { StagePerfProfiler } from '../../src/main/services/observability/stage-perf-profiler'

const shouldRun = process.env.PV_RUN_INTEGRITY_BENCH === '1'

interface BenchFixtures {
  presetName: string
  totalItems: number
  uniqueVaultCopies: number
  duplicateCount: number
  uniquePayloadBytes: number
  workDir: string
  sourceDir: string
  vaultDir: string
  backupDir: string
  restoreProfileDir: string
  restoreVaultDir: string
  recoveryProfileDir: string
  userDataDir: string
  annotationsDir: string
  uniqueFiles: Array<{
    originalPath: string
    fileName: string
    extension: string
    category: 'photo' | 'document'
    byteSize: number
    birthtimeMs: number
    mtimeMs: number
    sha256: string
  }>
  duplicateFiles: Array<{
    originalPath: string
    fileName: string
    extension: string
    category: 'photo' | 'document'
    byteSize: number
    birthtimeMs: number
    mtimeMs: number
    sha256: string
  }>
}

function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex').toLowerCase()
}

describe.skipIf(!shouldRun)('Permanent Integrity & Stress Benchmark (opt-in)', () => {
  it('executes catalog, vault import, encrypted backup, interrupted/incremental backup, restore, cancel & catalog recovery', async () => {
    const fixturesPath = process.env.PV_INTEGRITY_BENCH_FIXTURES!
    const resultPath = process.env.PV_INTEGRITY_BENCH_RESULT!
    const fx = JSON.parse(readFileSync(fixturesPath, 'utf8')) as BenchFixtures

    const catalogPath = join(fx.userDataDir, 'vault-catalog.db')
    const journal = new AnnotationJournal({
      storageDir: fx.annotationsDir,
      sourceRoots: () => [fx.sourceDir],
      vaultPath: () => fx.vaultDir
    })
    await journal.initialize()
    const catalog = CatalogDatabase.open({ catalogPath, journal })
    const vault = initializeVault({
      vaultPath: fx.vaultDir,
      vaultName: 'Integrity Benchmark Vault'
    })
    catalog.registerVault({
      vaultId: vault.vaultId,
      vaultPath: fx.vaultDir,
      name: vault.vaultName,
      createdAtMs: vault.createdAtMs
    })

    const h = monitorEventLoopDelay({ resolution: 10 })
    h.enable()
    let peakRssBytes = process.memoryUsage().rss
    let peakHeapBytes = process.memoryUsage().heapUsed
    const sampleMem = (): void => {
      const m = process.memoryUsage()
      if (m.rss > peakRssBytes) peakRssBytes = m.rss
      if (m.heapUsed > peakHeapBytes) peakHeapBytes = m.heapUsed
    }

    const timingsMs: Record<string, number> = {}
    const recoverySecret = 'bench-recovery-secret-2026-isolated'
    const profiler = new StagePerfProfiler({ resolutionMs: 10, memSampleIntervalMs: 50 })

    try {
      // 1. Catalog population (physical files + synthetic extra catalog rows to reach totalItems)
      const allPhysical = [...fx.uniqueFiles, ...fx.duplicateFiles]
      const syntheticExtraCount = Math.max(0, fx.totalItems - allPhysical.length)
      const batchSize = 500
      const nowMs = Date.now()
      const locRows: Array<{
        fileLocationId: number
        discoveryObservationId: number
        hashObservationId: number
        firstDiscoveredAtMs: number
        lastSeenAtMs: number
        hashedAtMs: number
        file: (typeof allPhysical)[number]
      }> = []

      await profiler.measure(
        'catalog_populate',
        async () => {
          for (let i = 0; i < allPhysical.length; i += batchSize) {
            const chunk = allPhysical.slice(i, i + batchSize)
            catalog.persistDiscoveryBatch(
              fx.sourceDir,
              chunk.map((f) => ({
                originalPath: f.originalPath,
                fileName: f.fileName,
                extension: f.extension,
                category: f.category,
                byteSize: f.byteSize,
                birthtimeMs: f.birthtimeMs,
                mtimeMs: f.mtimeMs,
                discoveredAtMs: nowMs
              }))
            )
            catalog.recordHashObservationsBatch(
              chunk.map((f) => ({
                originalPath: f.originalPath,
                sha256: f.sha256,
                observedByteSize: f.byteSize,
                observedMtimeMs: f.mtimeMs,
                hashedAtMs: nowMs
              }))
            )
            for (const f of chunk) {
              const loc = catalog.getFileLocationByPath(f.originalPath)!
              const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]!
              locRows.push({
                fileLocationId: loc.id,
                discoveryObservationId: loc.discoveryObservationId,
                hashObservationId: hashObs.id,
                firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
                lastSeenAtMs: loc.lastSeenAtMs,
                hashedAtMs: hashObs.hashedAtMs,
                file: f
              })
            }
            sampleMem()
          }

          if (syntheticExtraCount > 0) {
            for (let i = 0; i < syntheticExtraCount; i += batchSize) {
              const count = Math.min(batchSize, syntheticExtraCount - i)
              catalog.persistDiscoveryBatch(
                fx.sourceDir,
                Array.from({ length: count }, (_, j) => {
                  const idx = i + j
                  const fileName = `synthetic_cat_${String(idx).padStart(6, '0')}.jpg`
                  return {
                    originalPath: join(fx.sourceDir, fileName),
                    fileName,
                    extension: '.jpg',
                    category: 'photo' as const,
                    byteSize: 4096,
                    birthtimeMs: nowMs - idx * 1000,
                    mtimeMs: nowMs - idx * 1000,
                    discoveredAtMs: nowMs
                  }
                })
              )
            }
          }
        },
        { category: 'fixture', itemCount: allPhysical.length + syntheticExtraCount }
      )
      timingsMs.catalogPopulateMs = profiler.getSamples().at(-1)?.durationMs ?? 0

      // 2. Real vault import of all unique files + exact duplicates
      let importedVaultCopyOperations = 0
      const uniqueShas = new Set<string>()
      const expectedRestoredBySha = new Map<string, { path: string; size: number }>()
      const totalLogicalBytes = allPhysical.reduce((s, f) => s + f.byteSize, 0)
      await profiler.measure(
        'vault_import',
        async () => {
          for (const row of locRows) {
            const res = await copyAndVerifyFileToVault({
              vaultPath: fx.vaultDir,
              vaultId: vault.vaultId,
              importJobId: 'bench-import-1',
              source: {
                fileLocationId: row.fileLocationId,
                discoveryObservationId: row.discoveryObservationId,
                originalPath: row.file.originalPath,
                fileName: row.file.fileName,
                extension: row.file.extension,
                category: row.file.category,
                recordedFacts: {
                  byteSize: row.file.byteSize,
                  filesystemBirthtimeMs: row.file.birthtimeMs,
                  filesystemMtimeMs: row.file.mtimeMs,
                  firstDiscoveredAtMs: row.firstDiscoveredAtMs,
                  lastSeenAtMs: row.lastSeenAtMs,
                  hashObservationId: row.hashObservationId,
                  hashVerifiedAtMs: row.hashedAtMs
                },
                inferredMetadata: { inferredCaptureTimeMs: null },
                reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
                expectedSha256: row.file.sha256,
                expectedByteSize: row.file.byteSize
              }
            })
            expect(res.status).toBe('success')
            if (res.status === 'success') {
              catalog.recordVaultCopy({
                vaultId: vault.vaultId,
                sha256: res.sha256,
                byteSize: res.byteSize,
                relativePath: res.relativePath,
                manifestRelativePath: res.manifestRelativePath,
                verifiedAtMs: nowMs
              })
              importedVaultCopyOperations += 1
              uniqueShas.add(res.sha256)
              expectedRestoredBySha.set(res.sha256, {
                path: res.relativePath,
                size: res.byteSize
              })
            }
            if (importedVaultCopyOperations % 250 === 0) sampleMem()
          }
          await journal.drainPendingWrites()
          catalog.close()
        },
        { category: 'app', itemCount: locRows.length, byteCount: totalLogicalBytes }
      )
      timingsMs.vaultImportMs = profiler.getSamples().at(-1)?.durationMs ?? 0

      // 3. Full encrypted backup
      const snap1 = '2026-12-27T09-00-00-001Z_b1a10001'
      const fullBackup = await profiler.measure(
        'full_backup',
        () =>
          runLocalBackup({
            jobId: 'bench-full-1',
            snapshotId: snap1,
            backupRepoDir: fx.backupDir,
            catalogPath,
            annotationsDir: fx.annotationsDir,
            userDataDir: fx.userDataDir,
            sourceRoots: [fx.sourceDir],
            vaultRoots: [fx.vaultDir],
            appVersion: '0.1.4',
            encryptionMode: 'aes-256-gcm-v1',
            recoverySecret
          }),
        { category: 'app', itemCount: uniqueShas.size, byteCount: fx.uniquePayloadBytes }
      )
      timingsMs.fullBackupMs = profiler.getSamples().at(-1)?.durationMs ?? 0
      sampleMem()

      // 4. Cancelled backup (mid-stream cancel check)
      const cancelAc = new AbortController()
      let cancelStartMs = 0
      let cancelResponseMs = 0
      await profiler.measure(
        'cancelled_backup',
        async () => {
          await expect(
            runLocalBackup({
              jobId: 'bench-cancel-1',
              snapshotId: '2026-12-27T09-01-00-001Z_b1a10002',
              backupRepoDir: fx.backupDir,
              catalogPath,
              annotationsDir: fx.annotationsDir,
              userDataDir: fx.userDataDir,
              sourceRoots: [fx.sourceDir],
              vaultRoots: [fx.vaultDir],
              appVersion: '0.1.4',
              encryptionMode: 'aes-256-gcm-v1',
              recoverySecret,
              signal: cancelAc.signal,
              onChunkVerified: () => {
                if (!cancelAc.signal.aborted) {
                  cancelStartMs = performance.now()
                  cancelAc.abort()
                }
              }
            })
          ).rejects.toThrow(/cancel/i)
        },
        { category: 'app' }
      )
      cancelResponseMs = cancelStartMs > 0 ? Math.round(performance.now() - cancelStartMs) : 0

      // 5. Incremental backup (reuses chunks from snap1)
      const snap2 = '2026-12-27T09-02-00-001Z_b1a10003'
      const incBackup = await profiler.measure(
        'incremental_backup',
        () =>
          runLocalBackup({
            jobId: 'bench-inc-1',
            snapshotId: snap2,
            backupRepoDir: fx.backupDir,
            catalogPath,
            annotationsDir: fx.annotationsDir,
            userDataDir: fx.userDataDir,
            sourceRoots: [fx.sourceDir],
            vaultRoots: [fx.vaultDir],
            appVersion: '0.1.4',
            encryptionMode: 'aes-256-gcm-v1',
            recoverySecret
          }),
        { category: 'app', itemCount: uniqueShas.size, byteCount: fx.uniquePayloadBytes }
      )
      timingsMs.incrementalBackupMs = profiler.getSamples().at(-1)?.durationMs ?? 0
      sampleMem()

      // 6. Cancelled restore check
      const restoreCancelTarget = join(fx.workDir, 'restore-cancel-test')
      const restoreCancelProfile = join(restoreCancelTarget, 'profile')
      const restoreCancelVault = join(restoreCancelTarget, 'vault')
      mkdirSync(restoreCancelTarget, { recursive: true })
      const rcAc = new AbortController()
      let rcStart = 0
      await profiler.measure(
        'cancelled_restore',
        async () => {
          await expect(
            restoreRecoveryPointToIsolatedProfile({
              backupRepoDir: fx.backupDir,
              snapshotId: snap1,
              targetProfileDir: restoreCancelProfile,
              targetVaultDir: restoreCancelVault,
              activeUserDataDir: fx.userDataDir,
              activeSourceRoots: [fx.sourceDir],
              activeVaultRoots: [fx.vaultDir],
              recoverySecret,
              signal: rcAc.signal,
              onProgress: () => {
                if (!rcAc.signal.aborted) {
                  rcStart = performance.now()
                  rcAc.abort()
                }
              }
            })
          ).rejects.toThrow(/cancel/i)
        },
        { category: 'app' }
      )
      const restoreCancelResponseMs = rcStart > 0 ? Math.round(performance.now() - rcStart) : 0
      rmSync(restoreCancelTarget, { recursive: true, force: true })

      // 7. Full restore + independent SHA-256 check of every unique vault copy
      const restored = await profiler.measure(
        'full_restore',
        () =>
          restoreRecoveryPointToIsolatedProfile({
            backupRepoDir: fx.backupDir,
            snapshotId: snap2,
            targetProfileDir: fx.restoreProfileDir,
            targetVaultDir: fx.restoreVaultDir,
            activeUserDataDir: fx.userDataDir,
            activeSourceRoots: [fx.sourceDir],
            activeVaultRoots: [fx.vaultDir],
            recoverySecret
          }),
        { category: 'app', itemCount: uniqueShas.size, byteCount: fx.uniquePayloadBytes }
      )
      timingsMs.fullRestoreMs = profiler.getSamples().at(-1)?.durationMs ?? 0
      sampleMem()

      let restoredVerified = 0
      let restoredMismatches = 0
      await profiler.measure(
        'independent_sha_verify',
        () => {
          for (const [sha, info] of expectedRestoredBySha.entries()) {
            const restoredPath = join(fx.restoreVaultDir, info.path)
            if (!existsSync(restoredPath) || sha256File(restoredPath) !== sha) {
              restoredMismatches += 1
            } else {
              restoredVerified += 1
            }
          }
        },
        {
          category: 'verify',
          itemCount: expectedRestoredBySha.size,
          byteCount: fx.uniquePayloadBytes
        }
      )
      timingsMs.independentShaVerifyMs = profiler.getSamples().at(-1)?.durationMs ?? 0
      expect(restoredMismatches).toBe(0)

      // 8. Catalog recovery cancellation + full catalog recovery from surviving vault
      const recCancelProfile = join(fx.workDir, `recovery-cancel-${randomUUID().slice(0, 8)}`)
      mkdirSync(recCancelProfile, { recursive: true })
      const recAc = new AbortController()
      let recCancelStart = 0
      await profiler.measure(
        'cancelled_catalog_recovery',
        async () => {
          await expect(
            recoverCatalogFromVaultManifests({
              sourceVaultDir: fx.vaultDir,
              targetProfileDir: recCancelProfile,
              activeUserDataDir: fx.userDataDir,
              activeSourceRoots: [fx.sourceDir],
              activeVaultPaths: [fx.vaultDir],
              signal: recAc.signal,
              onProgress: (p) => {
                if (!recAc.signal.aborted && p.completedCount >= 1) {
                  recCancelStart = performance.now()
                  recAc.abort()
                }
              }
            })
          ).rejects.toThrow(/cancel/i)
        },
        { category: 'app' }
      )
      const catalogRecoveryCancelResponseMs =
        recCancelStart > 0 ? Math.round(performance.now() - recCancelStart) : 0
      rmSync(recCancelProfile, { recursive: true, force: true })

      const recovered = await profiler.measure(
        'catalog_recovery',
        () =>
          recoverCatalogFromVaultManifests({
            sourceVaultDir: fx.vaultDir,
            targetProfileDir: fx.recoveryProfileDir,
            activeUserDataDir: fx.userDataDir,
            activeSourceRoots: [fx.sourceDir],
            activeVaultPaths: [fx.vaultDir]
          }),
        { category: 'app', itemCount: uniqueShas.size }
      )
      timingsMs.catalogRecoveryMs = profiler.getSamples().at(-1)?.durationMs ?? 0
      expect(recovered.recoveredVaultCopies).toBe(uniqueShas.size)

      h.disable()
      const postCleanupMem = process.memoryUsage()
      const result = {
        generatedCatalogEntries: allPhysical.length + syntheticExtraCount,
        importedVaultCopyOperations,
        uniquePhysicalVaultCopies: uniqueShas.size,
        totalLogicalBytes,
        timingsMs,
        backup: {
          fullObjectCount: fullBackup.totalObjectCount,
          fullWrittenChunks: fullBackup.writtenChunkCount,
          fullStoredBytes: fullBackup.totalStoredBytes,
          incrementalReusedChunks: incBackup.reusedChunkCount,
          incrementalWrittenChunks: incBackup.writtenChunkCount
        },
        restore: {
          verifiedFileCount: restored.verifiedFileCount,
          independentShaMatches: restoredVerified,
          independentShaMismatches: restoredMismatches
        },
        recovery: {
          recoveredVaultCopies: recovered.recoveredVaultCopies,
          recoveredFileLocations: recovered.recoveredFileLocations
        },
        cancellations: {
          backupCancelResponseMs: cancelResponseMs,
          restoreCancelResponseMs,
          catalogRecoveryCancelResponseMs
        },
        eventLoopDelayMs: {
          p50: Number((h.percentile(50) / 1e6).toFixed(2)),
          p95: Number((h.percentile(95) / 1e6).toFixed(2)),
          max: Number((h.max / 1e6).toFixed(2))
        },
        stageProfile: profiler.toJsonReport({
          preset: fx.presetName,
          totalItems: fx.totalItems,
          uniqueVaultCopies: fx.uniqueVaultCopies
        }),
        memoryMB: {
          peakRss: Number((peakRssBytes / 1024 ** 2).toFixed(1)),
          peakHeapUsed: Number((peakHeapBytes / 1024 ** 2).toFixed(1)),
          postRss: Number((postCleanupMem.rss / 1024 ** 2).toFixed(1)),
          postHeapUsed: Number((postCleanupMem.heapUsed / 1024 ** 2).toFixed(1))
        }
      }
      writeFileSync(resultPath, JSON.stringify(result, null, 2))
    } finally {
      h.disable()
    }
  })
})
