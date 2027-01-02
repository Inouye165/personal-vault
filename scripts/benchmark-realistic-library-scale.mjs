#!/usr/bin/env node
/**
 * Personal Vault — Realistic Mixed-Media Library Scale Benchmark (Batch 5B)
 *
 * Benchmarks two representative disposable scale presets inside a strictly
 * contained temp directory guarded by `.pv-disposable-library-owner.json`:
 *   1. `physical-1k`: >= 1,050 diverse physical files on disk (JPEG/PNG/WebP,
 *      portrait/landscape, EXIF-rotated, HEIC stub, real PD People & Pets,
 *      real FFmpeg videos, PDFs, scanned OCR PDFs, DOCX, TXT/MD, duplicates,
 *      corrupt/unsupported edge cases, Unicode & long filenames, nested folders).
 *   2. `catalog-10k`: >= 10,500 logical catalog entries extending the catalog
 *      (clearly distinguishing physical files, unique payloads, logical entries,
 *      storage bytes, generated fixtures, and real licensed media).
 *
 * Writes results to `docs/benchmarks/batch5b-realistic-scale-summary.json`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { generateRealisticLibrary } from './lib/realistic-library-generator.mjs'

const require = createRequire(import.meta.url)

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, max: 0, count: 0 }
  const s = arr.slice().sort((a, b) => a - b)
  const pick = (p) =>
    Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
  return { p50: pick(50), p95: pick(95), max: pick(100), count: s.length }
}

function compileHelpers(repoRoot) {
  const outDir = join(repoRoot, 'temp', 'scale-bench-build')
  mkdirSync(outDir, { recursive: true })
  const entry = join(outDir, 'entry.ts')
  const outfile = join(outDir, 'helpers.cjs')
  writeFileSync(
    entry,
    `export { CatalogDatabase } from '../../src/main/services/catalog/database';\n` +
      `export { initializeVault } from '../../src/main/services/vault/identity';\n` +
      `export { writeVaultManifest } from '../../src/main/services/vault/manifest';\n` +
      `export { runLocalBackup } from '../../src/main/services/backup/engine';\n` +
      `export { verifyRecoveryPoint, restoreRecoveryPointToIsolatedProfile } from '../../src/main/services/backup/restore';\n` +
      `export { AnnotationJournal } from '../../src/main/services/annotations/journal';\n`,
    'utf8'
  )
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    external: ['electron', 'sharp', 'onnxruntime-node']
  })
  return require(outfile)
}

function mediaKindForExt(ext) {
  if (['.jpg', '.jpeg', '.png', '.webp', '.heic'].includes(ext))
    return { category: 'photo', mediaKind: 'photo' }
  if (['.mp4', '.mov'].includes(ext)) return { category: 'photo', mediaKind: 'video' }
  return { category: 'document', mediaKind: 'document' }
}

async function main() {
  const repoRoot = resolve(import.meta.dirname, '..')
  const outPath = join(repoRoot, 'docs', 'benchmarks', 'batch5b-realistic-scale-summary.json')
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-scale-b5b-'))
  const sourceDir = join(workRoot, 'library')
  const profileDir = join(workRoot, 'profile')
  const annotationsDir = join(profileDir, 'annotations')
  const vaultDir = join(workRoot, 'vault')
  const backupDir = join(workRoot, 'backup-repo')
  const restoreProfileDir = join(workRoot, 'restored', 'profile')
  const restoreVaultDir = join(workRoot, 'restored', 'vault')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(annotationsDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const {
    CatalogDatabase,
    initializeVault,
    writeVaultManifest,
    runLocalBackup,
    verifyRecoveryPoint,
    restoreRecoveryPointToIsolatedProfile,
    AnnotationJournal
  } = compileHelpers(repoRoot)

  const TEST_KDF = { N: 1024, r: 8, p: 1, keyLenBytes: 32 }
  const TEST_SECRET = 'batch5b-scale-bench-secret-2026!'

  let activeCatalog = null
  try {
    console.log('[scale-bench] Generating physical-1k disposable mixed-media library...')
    const tGen0 = performance.now()
    const lib = await generateRealisticLibrary({
      repoRoot,
      targetDir: sourceDir,
      allowedBaseDir: workRoot,
      preset: 'physical-1k'
    })
    const genMs = Number((performance.now() - tGen0).toFixed(1))
    console.log(
      `[scale-bench] Generated physicalFiles=${lib.physicalFiles} uniquePayloads=${lib.uniquePayloads} logicalMB=${(lib.totalLogicalBytes / 1048576).toFixed(2)} uniqueMB=${(lib.uniqueStorageBytes / 1048576).toFixed(2)} videos=${lib.videoCount} realLicensed=${lib.realLicensedMediaCount} in ${genMs}ms`
    )

    // 1. Open catalog, register vault + source, ingest all physical files with real SHA-256 facts
    const catalogPath = join(profileDir, 'vault-catalog.db')
    const journal = new AnnotationJournal({
      storageDir: annotationsDir,
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    await journal.initialize()
    const tOpen0 = performance.now()
    const catalog = CatalogDatabase.open({ catalogPath, journal })
    activeCatalog = catalog
    const openMs1k = Number((performance.now() - tOpen0).toFixed(2))
    const vaultIdObj = initializeVault({ vaultPath: vaultDir, vaultName: 'Scale Bench Vault' })
    catalog.registerVault({
      vaultId: vaultIdObj.vaultId,
      vaultPath: vaultDir,
      name: vaultIdObj.vaultName,
      createdAtMs: vaultIdObj.createdAtMs
    })
    const src = catalog.registerSource(sourceDir)
    const db = catalog.getRawDb()

    const tIngest0 = performance.now()
    const seenHashes = new Set()
    let duplicateFiles = 0
    let vaultCopiedSample = 0
    let vaultCopyHashVerified = 0
    const now = Date.now()

    db.exec('BEGIN IMMEDIATE;')
    const insLoc = db.prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const insObs = db.prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    const insHash = db.prepare(
      `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    const insVaultCopy = db.prepare(
      `INSERT INTO vault_copies (vault_id, sha256, byte_size, relative_path, manifest_relative_path, verified_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )

    for (const [absPath, info] of lib.originals.entries()) {
      const name = basename(absPath)
      const ext = extname(name).toLowerCase()
      const { category, mediaKind } = mediaKindForExt(ext)
      const st = statSync(absPath)
      const locId = Number(
        insLoc.run(src.id, absPath, absPath.toLowerCase(), name, ext, category, mediaKind, now, now)
          .lastInsertRowid
      )
      const obsId = Number(
        insObs.run(locId, info.size, st.birthtimeMs, st.mtimeMs, now, now).lastInsertRowid
      )
      const hashObsId = Number(
        insHash.run(locId, obsId, info.sha, info.size, st.mtimeMs, now).lastInsertRowid
      )
      if (seenHashes.has(info.sha)) {
        duplicateFiles += 1
      } else {
        seenHashes.add(info.sha)
        // Copy a representative unique sample (up to 150 unique payloads) into the vault and verify SHA-256
        if (vaultCopiedSample < 150) {
          const prefix = info.sha.slice(0, 2)
          const relDir = join('files', prefix, info.sha)
          const absDir = join(vaultDir, relDir)
          mkdirSync(absDir, { recursive: true })
          const rawBytes = readFileSync(absPath)
          const dst = join(absDir, name)
          writeFileSync(dst, rawBytes)
          const checkSha = createHash('sha256')
            .update(readFileSync(dst))
            .digest('hex')
            .toLowerCase()
          if (checkSha !== info.sha) {
            throw new Error(
              `Vault copy SHA-256 mismatch for ${name}: expected ${info.sha}, got ${checkSha}`
            )
          }
          vaultCopyHashVerified += 1
          const vaultRelPath = join(relDir, name).replace(/\\/g, '/')
          const manifestRelPath = join(relDir, 'manifest.json').replace(/\\/g, '/')
          writeVaultManifest(
            vaultDir,
            {
              formatVersion: 1,
              vaultId: vaultIdObj.vaultId,
              sha256: info.sha,
              byteSize: info.size,
              managedCopy: {
                relativePath: vaultRelPath,
                fileName: name,
                publishedAtMs: now,
                verifiedSha256: info.sha,
                verifiedByteSize: info.size
              },
              sources: [
                {
                  fileLocationId: locId,
                  originalPath: absPath,
                  fileName: name,
                  extension: ext,
                  category,
                  recordedFacts: {
                    byteSize: info.size,
                    filesystemBirthtimeMs: st.birthtimeMs,
                    filesystemMtimeMs: st.mtimeMs,
                    firstDiscoveredAtMs: now,
                    lastSeenAtMs: now,
                    discoveryObservationId: obsId,
                    hashObservationId: hashObsId,
                    hashVerifiedAtMs: now
                  },
                  inferredMetadata: { inferredCaptureTimeMs: null },
                  reviewDecisions: { isPreferred: true, duplicateReviewStatus: null },
                  importResult: {
                    importJobId: 'scale-bench',
                    importedAtMs: now,
                    verifiedSourceSha256: info.sha,
                    verifiedSourceByteSize: info.size,
                    sourceStability: {
                      preCopyMtimeMs: st.mtimeMs,
                      postCopyMtimeMs: st.mtimeMs,
                      preCopyByteSize: info.size,
                      postCopyByteSize: info.size
                    }
                  }
                }
              ]
            },
            'scale-bench'
          )
          insVaultCopy.run(
            vaultIdObj.vaultId,
            info.sha,
            info.size,
            vaultRelPath,
            manifestRelPath,
            now,
            now,
            now
          )
          vaultCopiedSample += 1
        }
      }
    }
    db.exec('COMMIT;')
    const ingestMs1k = Number((performance.now() - tIngest0).toFixed(1))

    // Measure query latencies at 1k scale
    const galleryTimes1k = []
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now()
      db.prepare(
        `SELECT fl.id, fl.file_name, fl.media_kind, obs.byte_size, ho.sha256
         FROM file_locations fl
         INNER JOIN discovery_observations obs ON obs.file_location_id = fl.id AND obs.is_current = 1
         INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         ORDER BY fl.id ASC LIMIT 120 OFFSET ?`
      ).all((i % 5) * 120)
      galleryTimes1k.push(performance.now() - t0)
    }
    const searchTimes1k = []
    const terms = ['%mountain%', '%receipt%', '%warranty%', '%garden%', '%lake%']
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now()
      db.prepare(
        `SELECT id, file_name, original_path FROM file_locations WHERE LOWER(file_name) LIKE ? LIMIT 50`
      ).all(terms[i % terms.length])
      searchTimes1k.push(performance.now() - t0)
    }

    // Encrypted local backup, verify & isolated restore at 1k scale
    const snapId = `snap-scale-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}`
    const tBk0 = performance.now()
    const bkRes = await runLocalBackup({
      jobId: randomUUID(),
      snapshotId: snapId,
      backupRepoDir: backupDir,
      catalogPath,
      annotationsDir,
      userDataDir: profileDir,
      sourceRoots: [sourceDir],
      vaultRoots: [vaultDir],
      appVersion: '0.1.4-scale-bench',
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })
    const backupMs1k = Number((performance.now() - tBk0).toFixed(1))

    const tVer0 = performance.now()
    const verRes = await verifyRecoveryPoint({
      backupRepoDir: backupDir,
      snapshotId: snapId,
      recoverySecret: TEST_SECRET,
      expectedRepositoryId: bkRes.repositoryId
    })
    const verifyMs1k = Number((performance.now() - tVer0).toFixed(1))

    const tRst0 = performance.now()
    const rstRes = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: backupDir,
      snapshotId: snapId,
      targetProfileDir: restoreProfileDir,
      targetVaultDir: restoreVaultDir,
      recoverySecret: TEST_SECRET,
      expectedRepositoryId: bkRes.repositoryId
    })
    const restoreMs1k = Number((performance.now() - tRst0).toFixed(1))

    const rDb = new DatabaseSync(join(restoreProfileDir, 'vault-catalog.db'), { readOnly: true })
    const restoreIntegrity =
      rDb.prepare('PRAGMA integrity_check;').get()?.integrity_check ?? 'error'
    const restoreFkViolations = rDb.prepare('PRAGMA foreign_key_check;').all().length
    rDb.close()

    // 2. Extend catalog to >= 10,500 logical entries (catalog-10k preset)
    const targetLogical = 10500
    const extraNeeded = Math.max(0, targetLogical - lib.physicalFiles)
    const tExtend0 = performance.now()
    db.exec('BEGIN IMMEDIATE;')
    for (let i = 0; i < extraNeeded; i++) {
      const folder = `synthetic_logical/${Math.floor(i / 500)}`
      const name = `logical_entry_${String(i).padStart(5, '0')}_${['mountain', 'beach', 'garden', 'receipt', 'lake'][i % 5]}.jpg`
      const fakePath = join(sourceDir, folder, name)
      const locId = Number(
        insLoc.run(
          src.id,
          fakePath,
          fakePath.toLowerCase(),
          name,
          '.jpg',
          'photo',
          'photo',
          now,
          now
        ).lastInsertRowid
      )
      const obsId = Number(
        insObs.run(locId, 4096 + (i % 1024), now - i * 1000, now - i * 500, now, now)
          .lastInsertRowid
      )
      const sha = createHash('sha256').update(`logical-entry-${i}`).digest('hex')
      insHash.run(locId, obsId, sha, 4096 + (i % 1024), now - i * 500, now)
    }
    db.exec('COMMIT;')
    const extend10kMs = Number((performance.now() - tExtend0).toFixed(1))
    const totalLogical10k = Number(db.prepare('SELECT COUNT(*) AS c FROM file_locations').get().c)
    catalog.close()

    // Re-open at 10k scale and measure startup, gallery page, search, identity list & SQLite integrity
    const tReopen0 = performance.now()
    const cat10k = CatalogDatabase.open({ catalogPath, journal })
    const reopenMs10k = Number((performance.now() - tReopen0).toFixed(2))
    const db10k = cat10k.getRawDb()

    const galleryTimes10k = []
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now()
      db10k
        .prepare(
          `SELECT fl.id, fl.file_name, fl.media_kind, obs.byte_size, ho.sha256
           FROM file_locations fl
           INNER JOIN discovery_observations obs ON obs.file_location_id = fl.id AND obs.is_current = 1
           INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
           ORDER BY fl.id ASC LIMIT 120 OFFSET ?`
        )
        .all((i % 20) * 400)
      galleryTimes10k.push(performance.now() - t0)
    }
    const searchTimes10k = []
    for (let i = 0; i < 25; i++) {
      const t0 = performance.now()
      db10k
        .prepare(
          `SELECT id, file_name, original_path FROM file_locations WHERE LOWER(file_name) LIKE ? LIMIT 50`
        )
        .all(terms[i % terms.length])
      searchTimes10k.push(performance.now() - t0)
    }
    const peopleTimes10k = []
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now()
      db10k
        .prepare(`SELECT id, display_name, species FROM identities WHERE is_hidden = 0 LIMIT 100`)
        .all()
      peopleTimes10k.push(performance.now() - t0)
    }
    const integrity10k = db10k.prepare('PRAGMA integrity_check;').get()?.integrity_check ?? 'error'
    const fk10k = db10k.prepare('PRAGMA foreign_key_check;').all().length
    cat10k.close()

    const dbSizeMB10k = Number((statSync(catalogPath).size / 1048576).toFixed(2))

    const report = {
      generatedAtIso: new Date().toISOString(),
      physical1k: {
        generationMs: genMs,
        physicalFiles: lib.physicalFiles,
        uniquePayloads: lib.uniquePayloads,
        duplicateFiles,
        logicalCatalogEntries: lib.physicalFiles,
        totalLogicalMB: Number((lib.totalLogicalBytes / 1048576).toFixed(2)),
        uniqueStorageMB: Number((lib.uniqueStorageBytes / 1048576).toFixed(2)),
        generatedFixturesCount: lib.generatedFixturesCount,
        realLicensedMediaCount: lib.realLicensedMediaCount,
        videoFiles: lib.videoCount,
        hasFfmpeg: lib.hasFfmpeg,
        vaultCopiedSample,
        vaultCopyHashVerified,
        catalogOpenMs: openMs1k,
        ingestAndHashMs: ingestMs1k,
        galleryQueryMs: stats(galleryTimes1k),
        searchQueryMs: stats(searchTimes1k),
        backupMs: backupMs1k,
        verifyMs: verifyMs1k,
        verifyObjects: verRes.verifiedObjectCount,
        restoreMs: restoreMs1k,
        restoreVerifiedFiles: rstRes.verifiedFileCount,
        restoreIntegrity,
        restoreFkViolations
      },
      catalog10k: {
        physicalFilesBackedOnDisk: lib.physicalFiles,
        syntheticLogicalRowsAdded: extraNeeded,
        logicalCatalogEntries: totalLogical10k,
        extendMs: extend10kMs,
        catalogReopenMs: reopenMs10k,
        dbSizeMB: dbSizeMB10k,
        galleryQueryMs: stats(galleryTimes10k),
        searchQueryMs: stats(searchTimes10k),
        peopleListQueryMs: stats(peopleTimes10k),
        integrityCheck: integrity10k,
        foreignKeyViolations: fk10k
      }
    }

    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
    console.log(`[scale-bench] WROTE ${outPath}`)
    console.log(JSON.stringify(report, null, 2))
  } catch (err) {
    console.error('[scale-bench] INNER ERROR:', err)
    throw err
  } finally {
    try {
      activeCatalog?.close()
    } catch {
      /* ignore */
    }
    try {
      rmSync(workRoot, { recursive: true, force: true })
    } catch {
      /* ignore cleanup EBUSY */
    }
  }
}

main().catch((err) => {
  console.error('[scale-bench] FAILED:', err)
  process.exit(1)
})
