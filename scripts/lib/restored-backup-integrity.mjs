/**
 * Hardened restore integrity verifier for Personal Vault Schema-35 snapshots.
 *
 * Designed for Node.js 22 (`node:sqlite` DatabaseSync, read-only open) and
 * called by both scripts/verify-restored-backup-integrity.mjs and the live
 * backup acceptance kit's Verify-Restored-Integrity.ps1 wrapper.
 *
 * Checks:
 * 1. Expected SQLite schema version (PRAGMA user_version === expectedSchema).
 * 2. SQLite database integrity (PRAGMA integrity_check === 'ok').
 * 3. Foreign-key consistency (PRAGMA foreign_key_check empty + explicit joins).
 * 4. Active vault record matches vault.json inside restoredVaultDir.
 * 5. Original synthetic source fixtures match SOURCE-SHA256-MANIFEST.json.
 * 6. Snapshot-specific expectations ('initial' vs 'incremental'):
 *    - Exact file_locations count and records (no missing or unexpected rows).
 *    - Current discovery_observations + active hash_observations metadata/size/hash.
 *    - Exact deduplicated vault_copies count and records.
 *    - Physical payload existence, exact byteSize, and SHA-256 hash.
 *    - Portable manifest.json sidecar schema, verified hash/size, and complete
 *      deduplicated sources[] references.
 *    - Zero unexpected/stray payload or sidecar files under restoredVaultDir.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function normRel(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase()
}

function walkRelativeFiles(rootDir) {
  const results = []
  if (!existsSync(rootDir)) return results
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
      } else if (entry.isFile()) {
        results.push(relative(rootDir, abs).replace(/\\/g, '/'))
      }
    }
  }
  walk(rootDir)
  return results.sort()
}

function normalizeStage(snapshotStage) {
  const s = String(snapshotStage || 'incremental')
    .trim()
    .toLowerCase()
  if (s === 'initial' || s === 'incremental') return s
  throw new Error(`Invalid snapshotStage '${snapshotStage}'. Expected 'initial' or 'incremental'.`)
}

function selectExpectedFixtures(allFiles, stage) {
  if (stage === 'initial') {
    return allFiles.filter(
      (f) => f.group === 'initial' || normRel(f.relativePath).startsWith('initial/')
    )
  }
  return allFiles.slice()
}

/**
 * Verifies a restored profile + vault directory against a source manifest and
 * snapshot stage expectations.
 */
export function verifyRestoredBackupIntegrity({
  restoredProfileDir,
  restoredVaultDir,
  manifestPath,
  sourcesRoot,
  snapshotStage = 'incremental',
  expectedSchema = 35
}) {
  const errors = []
  const warnings = []
  let stage
  try {
    stage = normalizeStage(snapshotStage)
  } catch (err) {
    return {
      ok: false,
      nodeVersion: process.version,
      snapshotStage: String(snapshotStage),
      expectedSchema,
      errors: [err.message],
      warnings
    }
  }

  const dbPath = join(restoredProfileDir, 'vault-catalog.db')
  const summary = {
    ok: false,
    nodeVersion: process.version,
    snapshotStage: stage,
    expectedSchema,
    actualSchema: null,
    integrity: null,
    foreignKeyViolations: 0,
    expectedFileCount: 0,
    actualFileLocationCount: 0,
    expectedUniqueCopyCount: 0,
    actualVaultCopyCount: 0,
    deduplicatedGroups: 0,
    missingPayloads: 0,
    corruptedPayloads: 0,
    unexpectedPayloads: 0,
    sourceMismatches: 0,
    manifestErrors: 0,
    errors,
    warnings
  }

  if (!existsSync(manifestPath)) {
    errors.push(`Source manifest not found: ${manifestPath}`)
    return summary
  }
  if (!existsSync(dbPath)) {
    errors.push(`Restored catalog database not found: ${dbPath}`)
    return summary
  }
  if (!existsSync(restoredVaultDir)) {
    errors.push(`Restored vault directory not found: ${restoredVaultDir}`)
    return summary
  }

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (err) {
    errors.push(`Failed to parse source manifest JSON: ${err.message}`)
    return summary
  }

  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push('Source manifest contains no files array entries.')
    return summary
  }

  // 1. Verify original synthetic source fixtures on disk remain unmodified
  for (const srcEntry of manifest.files) {
    const abs = join(sourcesRoot, srcEntry.relativePath)
    if (!existsSync(abs)) {
      summary.sourceMismatches += 1
      errors.push(`Source fixture missing or modified: ${srcEntry.relativePath}`)
      continue
    }
    const st = statSync(abs)
    const digest = sha256File(abs)
    if (st.size !== srcEntry.byteSize || digest !== String(srcEntry.sha256).toLowerCase()) {
      summary.sourceMismatches += 1
      errors.push(
        `Source fixture mismatch/modified for ${srcEntry.relativePath}: expected size=${srcEntry.byteSize} sha256=${srcEntry.sha256}, got size=${st.size} sha256=${digest}`
      )
    }
  }

  // 2. Compute snapshot-specific expected fixtures & unique deduplicated hashes
  const expectedFixtures = selectExpectedFixtures(manifest.files, stage)
  summary.expectedFileCount = expectedFixtures.length
  if (expectedFixtures.length === 0) {
    errors.push(`No expected fixtures matched snapshotStage='${stage}'.`)
    return summary
  }

  const expectedByHash = new Map()
  for (const fx of expectedFixtures) {
    const hash = String(fx.sha256).toLowerCase()
    const bucket = expectedByHash.get(hash) ?? { sha256: hash, byteSize: fx.byteSize, fixtures: [] }
    if (bucket.byteSize !== fx.byteSize) {
      errors.push(
        `Manifest invariant failure: conflicting byteSize for hash ${hash} (${bucket.byteSize} vs ${fx.byteSize})`
      )
    }
    bucket.fixtures.push(fx)
    expectedByHash.set(hash, bucket)
  }
  summary.expectedUniqueCopyCount = expectedByHash.size
  summary.deduplicatedGroups = [...expectedByHash.values()].filter(
    (b) => b.fixtures.length > 1
  ).length

  // 3. Open restored SQLite catalog read-only and verify schema, integrity, and FKs
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const hasMigrationsTable = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
        )
        .get()
    )
    if (!hasMigrationsTable) {
      summary.actualSchema = null
      errors.push('Restored SQLite catalog is missing schema_migrations table.')
    } else {
      const schemaRow = db
        .prepare('SELECT MAX(version) AS max_version FROM schema_migrations')
        .get()
      summary.actualSchema =
        schemaRow && schemaRow.max_version != null ? Number(schemaRow.max_version) : null
      if (summary.actualSchema !== expectedSchema) {
        errors.push(
          `SQLite schema version mismatch: expected ${expectedSchema}, got ${summary.actualSchema}`
        )
      }
    }

    const integrityRow = db.prepare('PRAGMA integrity_check').get()
    summary.integrity = integrityRow?.integrity_check ?? null
    if (summary.integrity !== 'ok') {
      errors.push(`SQLite integrity_check failed: ${summary.integrity}`)
    }

    const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
    summary.foreignKeyViolations = fkViolations.length
    if (fkViolations.length > 0) {
      errors.push(`SQLite foreign_key_check reported ${fkViolations.length} violation(s)`)
    }

    // 4. Verify active vault record & vault.json marker
    const vaultJsonPath = join(restoredVaultDir, 'vault.json')
    let vaultJson = null
    if (!existsSync(vaultJsonPath)) {
      errors.push(`Missing vault.json in restored vault directory: ${vaultJsonPath}`)
    } else {
      try {
        vaultJson = JSON.parse(readFileSync(vaultJsonPath, 'utf8'))
      } catch (err) {
        errors.push(`Failed to parse vault.json: ${err.message}`)
      }
    }

    const activeVaults = db.prepare('SELECT * FROM vaults WHERE is_active = 1').all()
    if (activeVaults.length !== 1) {
      errors.push(`Expected exactly 1 active vault row; got ${activeVaults.length}`)
    } else if (vaultJson && vaultJson.vaultId !== activeVaults[0].vault_id) {
      errors.push(
        `Active vault_id mismatch: catalog='${activeVaults[0].vault_id}' vs vault.json='${vaultJson.vaultId}'`
      )
    }

    // 5. Verify catalog records & relational correspondence
    const fileLocations = db.prepare('SELECT * FROM file_locations ORDER BY id').all()
    const currentObsRows = db
      .prepare('SELECT * FROM discovery_observations WHERE is_current = 1')
      .all()
    const activeHashRows = db.prepare('SELECT * FROM hash_observations WHERE is_active = 1').all()
    const vaultCopies = db.prepare('SELECT * FROM vault_copies ORDER BY id').all()

    summary.actualFileLocationCount = fileLocations.length
    summary.actualVaultCopyCount = vaultCopies.length

    if (fileLocations.length !== expectedFixtures.length) {
      errors.push(
        `Catalog file_locations count mismatch for snapshotStage='${stage}': expected ${expectedFixtures.length}, got ${fileLocations.length}`
      )
    }

    const obsByLoc = new Map()
    for (const obs of currentObsRows) {
      const list = obsByLoc.get(obs.file_location_id) ?? []
      list.push(obs)
      obsByLoc.set(obs.file_location_id, list)
    }

    const hashByLoc = new Map()
    for (const h of activeHashRows) {
      const list = hashByLoc.get(h.file_location_id) ?? []
      list.push(h)
      hashByLoc.set(h.file_location_id, list)
    }

    const matchedLocationIds = new Set()
    const locationIdsByHash = new Map()
    const locationsById = new Map(fileLocations.map((fl) => [fl.id, fl]))

    for (const fx of expectedFixtures) {
      const expectedHash = String(fx.sha256).toLowerCase()
      const expectedExt = extname(fx.fileName).toLowerCase()
      const candidates = fileLocations.filter((fl) => {
        if (matchedLocationIds.has(fl.id)) return false
        const sameName = fl.file_name === fx.fileName
        const sameNormRel = normRel(fl.original_path).endsWith(normRel(fx.relativePath))
        return sameName && sameNormRel
      })
      const fallbackCandidates =
        candidates.length > 0
          ? candidates
          : fileLocations.filter(
              (fl) => !matchedLocationIds.has(fl.id) && fl.file_name === fx.fileName
            )

      if (fallbackCandidates.length === 0) {
        errors.push(
          `Missing catalog file_locations entry for expected fixture '${fx.relativePath}'`
        )
        continue
      }

      const loc = fallbackCandidates[0]
      matchedLocationIds.add(loc.id)

      if (String(loc.extension || '').toLowerCase() !== expectedExt) {
        errors.push(
          `Metadata mismatch for file_locations id=${loc.id} (${fx.fileName}): extension '${loc.extension}' != '${expectedExt}'`
        )
      }

      const obsList = obsByLoc.get(loc.id) ?? []
      if (obsList.length !== 1) {
        errors.push(
          `Broken catalog reference for file_locations id=${loc.id} (${fx.fileName}): expected 1 current discovery_observation, got ${obsList.length}`
        )
        continue
      }
      const obs = obsList[0]
      if (obs.byte_size !== fx.byteSize) {
        errors.push(
          `discovery_observations byte_size mismatch for ${fx.fileName}: expected ${fx.byteSize}, got ${obs.byte_size}`
        )
      }
      if (!Number.isFinite(obs.filesystem_mtime_ms)) {
        errors.push(`Missing filesystem_mtime_ms metadata for ${fx.fileName}`)
      }

      const hList = hashByLoc.get(loc.id) ?? []
      if (hList.length !== 1) {
        errors.push(
          `Broken catalog reference for file_locations id=${loc.id} (${fx.fileName}): expected 1 active hash_observation, got ${hList.length}`
        )
        continue
      }
      const h = hList[0]
      if (h.discovery_observation_id !== obs.id) {
        errors.push(
          `Broken catalog reference for ${fx.fileName}: hash_observation discovery_observation_id=${h.discovery_observation_id} != current observation id=${obs.id}`
        )
      }
      const actualHash = String(h.sha256 || '').toLowerCase()
      if (actualHash !== expectedHash) {
        errors.push(
          `hash_observation SHA-256 mismatch for ${fx.fileName}: expected ${expectedHash}, got ${actualHash}`
        )
      }
      if (h.observed_byte_size !== fx.byteSize) {
        errors.push(
          `hash_observation observed_byte_size mismatch for ${fx.fileName}: expected ${fx.byteSize}, got ${h.observed_byte_size}`
        )
      }

      const bucket = locationIdsByHash.get(expectedHash) ?? []
      bucket.push(loc)
      locationIdsByHash.set(expectedHash, bucket)
    }

    for (const fl of fileLocations) {
      if (!matchedLocationIds.has(fl.id)) {
        errors.push(
          `Unexpected extra catalog file_locations entry for snapshotStage='${stage}': id=${fl.id} file_name='${fl.file_name}'`
        )
      }
    }

    // 6. Verify vault_copies count, deduplication, physical payloads, and sidecar manifests
    if (vaultCopies.length !== expectedByHash.size) {
      errors.push(
        `vault_copies count mismatch for snapshotStage='${stage}': expected ${expectedByHash.size} unique copies, got ${vaultCopies.length}`
      )
    }

    const expectedRelFiles = new Set(['vault.json'])
    const seenCopyHashes = new Set()

    for (const vc of vaultCopies) {
      const digest = String(vc.sha256 || '').toLowerCase()
      seenCopyHashes.add(digest)
      const expectedBucket = expectedByHash.get(digest)
      if (!expectedBucket) {
        summary.unexpectedPayloads += 1
        errors.push(
          `Unexpected vault_copies entry not in snapshotStage='${stage}': sha256=${digest} path=${vc.relative_path}`
        )
        continue
      }

      if (vc.byte_size !== expectedBucket.byteSize) {
        errors.push(
          `vault_copies byte_size mismatch for sha256=${digest}: expected ${expectedBucket.byteSize}, got ${vc.byte_size}`
        )
      }
      if (!Number.isFinite(vc.verified_at_ms) || vc.verified_at_ms <= 0) {
        errors.push(`vault_copies missing valid verified_at_ms for sha256=${digest}`)
      }

      const relPayload = String(vc.relative_path || '').replace(/\\/g, '/')
      const relManifest = String(vc.manifest_relative_path || '').replace(/\\/g, '/')
      expectedRelFiles.add(normRel(relPayload))
      expectedRelFiles.add(normRel(relManifest))

      const absPayload = join(restoredVaultDir, relPayload)
      if (!existsSync(absPayload)) {
        summary.missingPayloads += 1
        errors.push(`Missing restored payload file: ${relPayload} (sha256=${digest})`)
      } else {
        const st = statSync(absPayload)
        const actualSha = sha256File(absPayload)
        if (st.size !== vc.byte_size || actualSha !== digest) {
          summary.corruptedPayloads += 1
          errors.push(
            `Corrupted restored payload SHA-256/size mismatch for ${relPayload}: expected size=${vc.byte_size} sha256=${digest}, got size=${st.size} sha256=${actualSha}`
          )
        }
      }

      const absManifest = join(restoredVaultDir, relManifest)
      if (!existsSync(absManifest)) {
        summary.manifestErrors += 1
        errors.push(`Missing portable manifest sidecar: ${relManifest} (sha256=${digest})`)
      } else {
        try {
          const sidecar = JSON.parse(readFileSync(absManifest, 'utf8'))
          if (sidecar.formatVersion !== 1) {
            summary.manifestErrors += 1
            errors.push(
              `Invalid manifest formatVersion in ${relManifest}: expected 1, got ${sidecar.formatVersion}`
            )
          }
          if (String(sidecar.sha256 || '').toLowerCase() !== digest) {
            summary.manifestErrors += 1
            errors.push(`Manifest sha256 mismatch in ${relManifest}`)
          }
          if (sidecar.byteSize !== vc.byte_size) {
            summary.manifestErrors += 1
            errors.push(`Manifest byteSize mismatch in ${relManifest}`)
          }
          if (
            String(sidecar.managedCopy?.verifiedSha256 || '').toLowerCase() !== digest ||
            sidecar.managedCopy?.verifiedByteSize !== vc.byte_size
          ) {
            summary.manifestErrors += 1
            errors.push(`Manifest managedCopy verification metadata mismatch in ${relManifest}`)
          }
          if (!Array.isArray(sidecar.sources)) {
            summary.manifestErrors += 1
            errors.push(`Manifest sources array missing in ${relManifest}`)
          } else {
            const expectedLocs = locationIdsByHash.get(digest) ?? []
            const expectedNames = new Set(expectedBucket.fixtures.map((f) => f.fileName))
            const actualSourceNames = new Set(sidecar.sources.map((s) => s.fileName))
            if (sidecar.sources.length !== expectedBucket.fixtures.length) {
              summary.manifestErrors += 1
              errors.push(
                `Deduplication manifest sources count mismatch in ${relManifest}: expected ${expectedBucket.fixtures.length} source(s) for sha256=${digest}, got ${sidecar.sources.length}`
              )
            }
            for (const name of expectedNames) {
              if (!actualSourceNames.has(name)) {
                summary.manifestErrors += 1
                errors.push(
                  `Deduplication manifest source '${name}' missing from ${relManifest} for sha256=${digest}`
                )
              }
            }
            for (const s of sidecar.sources) {
              if (s.recordedFacts?.byteSize !== expectedBucket.byteSize) {
                summary.manifestErrors += 1
                errors.push(
                  `Manifest recordedFacts.byteSize mismatch for '${s.fileName}' in ${relManifest}`
                )
              }
              if (
                s.fileLocationId &&
                !locationsById.has(s.fileLocationId) &&
                expectedLocs.length > 0
              ) {
                summary.manifestErrors += 1
                errors.push(
                  `Manifest references missing catalog fileLocationId=${s.fileLocationId} in ${relManifest}`
                )
              }
            }
          }
        } catch (err) {
          summary.manifestErrors += 1
          errors.push(`Failed to parse manifest sidecar ${relManifest}: ${err.message}`)
        }
      }
    }

    for (const [digest] of expectedByHash.entries()) {
      if (!seenCopyHashes.has(digest)) {
        errors.push(`Missing vault_copies row for expected SHA-256 ${digest}`)
      }
    }

    // 7. Walk restored vault directory to detect unexpected/stray payload or sidecar files.
    // Permit Personal Vault's root-level .pv-restore-complete.json marker (valid JSON) while
    // rejecting .pv-restore-in-progress.json and any other unreferenced files.
    const restoreCompletePath = join(restoredVaultDir, '.pv-restore-complete.json')
    if (existsSync(restoreCompletePath)) {
      expectedRelFiles.add('.pv-restore-complete.json')
      try {
        const vaultComplete = JSON.parse(readFileSync(restoreCompletePath, 'utf8'))
        const profileCompletePath = join(restoredProfileDir, '.pv-restore-complete.json')
        if (existsSync(profileCompletePath)) {
          const profileComplete = JSON.parse(readFileSync(profileCompletePath, 'utf8'))
          if (
            vaultComplete?.restoreJobId &&
            profileComplete?.restoreJobId &&
            vaultComplete.restoreJobId !== profileComplete.restoreJobId
          ) {
            errors.push(
              `Restore marker restoreJobId mismatch: profile='${profileComplete.restoreJobId}' vs vault='${vaultComplete.restoreJobId}'`
            )
          }
        }
      } catch (err) {
        errors.push(`Invalid .pv-restore-complete.json marker: ${err.message}`)
      }
    }
    const diskFiles = walkRelativeFiles(restoredVaultDir)
    for (const rel of diskFiles) {
      if (!expectedRelFiles.has(normRel(rel))) {
        summary.unexpectedPayloads += 1
        errors.push(`Unexpected stray payload or file in restored vault: ${rel}`)
      }
    }
  } catch (err) {
    errors.push(`Unexpected verifier error: ${err.message}`)
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }

  summary.ok =
    errors.length === 0 &&
    summary.actualSchema === expectedSchema &&
    summary.integrity === 'ok' &&
    summary.foreignKeyViolations === 0 &&
    summary.missingPayloads === 0 &&
    summary.corruptedPayloads === 0 &&
    summary.unexpectedPayloads === 0 &&
    summary.sourceMismatches === 0 &&
    summary.manifestErrors === 0

  return summary
}

/**
 * Helper to avoid unused-import complaints when resolving caller paths.
 */
export function resolveVerifierPaths({
  restoredProfileDir,
  restoredVaultDir,
  manifestPath,
  sourcesRoot
}) {
  return {
    restoredProfileDir: resolve(normalize(restoredProfileDir)),
    restoredVaultDir: resolve(normalize(restoredVaultDir)),
    manifestPath: resolve(normalize(manifestPath)),
    sourcesRoot: resolve(normalize(sourcesRoot))
  }
}
