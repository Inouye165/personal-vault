// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyRestoredBackupIntegrity } from '../../scripts/lib/restored-backup-integrity.mjs'

const tempDirs: string[] = []

function makeTempDir(prefix = 'pv-restore-verify-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

interface FixtureDef {
  group: 'initial' | 'incremental-additions'
  relativePath: string
  fileName: string
  category: 'photo' | 'video' | 'document'
  content: Buffer
}

const FIXTURES: FixtureDef[] = [
  {
    group: 'initial',
    relativePath: 'initial/synth_sunrise.jpg',
    fileName: 'synth_sunrise.jpg',
    category: 'photo',
    content: Buffer.from('FAKEJPEG-SUNRISE-UNIQUE-PAYLOAD-001', 'utf8')
  },
  {
    group: 'initial',
    relativePath: 'initial/synth_sunrise_duplicate.jpg',
    fileName: 'synth_sunrise_duplicate.jpg',
    category: 'photo',
    content: Buffer.from('FAKEJPEG-SUNRISE-UNIQUE-PAYLOAD-001', 'utf8') // exact duplicate!
  },
  {
    group: 'initial',
    relativePath: 'initial/synth_forest.png',
    fileName: 'synth_forest.png',
    category: 'photo',
    content: Buffer.from('FAKEPNG-FOREST-PAYLOAD-002', 'utf8')
  },
  {
    group: 'initial',
    relativePath: 'initial/synth_clip.mp4',
    fileName: 'synth_clip.mp4',
    category: 'video',
    content: Buffer.from('FAKEMP4-CLIP-PAYLOAD-003', 'utf8')
  },
  {
    group: 'initial',
    relativePath: 'initial/synth_receipt.pdf',
    fileName: 'synth_receipt.pdf',
    category: 'document',
    content: Buffer.from('%PDF-1.4\nFAKE-RECEIPT-004\n', 'utf8')
  },
  {
    group: 'initial',
    relativePath: 'initial/synth_notes.docx',
    fileName: 'synth_notes.docx',
    category: 'document',
    content: Buffer.from('FAKEDOCX-NOTES-PAYLOAD-005', 'utf8')
  },
  {
    group: 'initial',
    relativePath: 'initial/synth_unicode_café_notes.txt',
    fileName: 'synth_unicode_café_notes.txt',
    category: 'document',
    content: Buffer.from('Café unicode notes payload 006\n', 'utf8')
  },
  {
    group: 'incremental-additions',
    relativePath: 'incremental-additions/synth_ocean_incremental.jpg',
    fileName: 'synth_ocean_incremental.jpg',
    category: 'photo',
    content: Buffer.from('FAKEJPEG-OCEAN-INCREMENTAL-007', 'utf8')
  },
  {
    group: 'incremental-additions',
    relativePath: 'incremental-additions/synth_incremental_note.txt',
    fileName: 'synth_incremental_note.txt',
    category: 'document',
    content: Buffer.from('Incremental note payload 008\n', 'utf8')
  }
]

function buildScenario(stage: 'initial' | 'incremental', schemaVersion = 35) {
  const root = makeTempDir()
  const sourcesRoot = join(root, 'synthetic-sources')
  const profileDir = join(root, 'restored-profile')
  const vaultDir = join(root, 'restored-vault')
  const manifestPath = join(root, 'SOURCE-SHA256-MANIFEST.json')
  mkdirSync(sourcesRoot, { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  // Always write all 9 synthetic source files to disk + manifest
  const manifestFiles = FIXTURES.map((f) => {
    const abs = join(sourcesRoot, f.relativePath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, f.content)
    return {
      group: f.group,
      relativePath: f.relativePath,
      fileName: f.fileName,
      byteSize: f.content.byteLength,
      mtimeMs: 1700000000000,
      sha256: sha256(f.content)
    }
  })
  writeFileSync(
    manifestPath,
    JSON.stringify({ schemaVersion: 35, files: manifestFiles }, null, 2),
    'utf8'
  )

  const vaultId = 'vault-test-uuid-001'
  writeFileSync(
    join(vaultDir, 'vault.json'),
    JSON.stringify({ formatVersion: 1, vaultId, name: 'Test Vault' }, null, 2),
    'utf8'
  )

  const dbPath = join(profileDir, 'vault-catalog.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    );

    CREATE TABLE sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_path TEXT NOT NULL,
      normalized_root_path TEXT NOT NULL UNIQUE,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'local'
    );

    CREATE TABLE file_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL REFERENCES sources(id),
      original_path TEXT NOT NULL,
      normalized_path TEXT NOT NULL UNIQUE,
      file_name TEXT NOT NULL,
      extension TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      media_kind TEXT,
      media_kind_inspected_at_ms INTEGER
    );

    CREATE TABLE discovery_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_location_id INTEGER NOT NULL REFERENCES file_locations(id),
      byte_size INTEGER NOT NULL,
      filesystem_birthtime_ms INTEGER,
      filesystem_mtime_ms INTEGER,
      inferred_capture_time_ms INTEGER,
      observed_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE hash_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_location_id INTEGER NOT NULL REFERENCES file_locations(id),
      discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id),
      sha256 TEXT NOT NULL,
      observed_byte_size INTEGER NOT NULL,
      observed_mtime_ms INTEGER,
      hashed_at_ms INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE vaults (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vault_id TEXT NOT NULL UNIQUE,
      vault_path TEXT NOT NULL,
      normalized_vault_path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      is_read_only INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE vault_copies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vault_id TEXT NOT NULL REFERENCES vaults(vault_id),
      sha256 TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      relative_path TEXT NOT NULL,
      manifest_relative_path TEXT NOT NULL,
      verified_at_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `)

  const now = 1700000001000
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)').run(
    schemaVersion,
    `schema_v${schemaVersion}`,
    now
  )
  db.prepare(
    'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms, source_kind) VALUES (?, ?, ?, ?, ?)'
  ).run(sourcesRoot, sourcesRoot.toLowerCase(), now, now, 'local')
  db.prepare(
    'INSERT INTO vaults (vault_id, vault_path, normalized_vault_path, name, created_at_ms, updated_at_ms, is_active, is_read_only) VALUES (?, ?, ?, ?, ?, ?, 1, 0)'
  ).run(vaultId, vaultDir, vaultDir.toLowerCase(), 'Test Vault', now, now)

  const included =
    stage === 'initial' ? FIXTURES.filter((f) => f.group === 'initial') : FIXTURES.slice()

  const byHash = new Map<
    string,
    {
      sha256: string
      byteSize: number
      ext: string
      content: Buffer
      sources: Array<{ fileLocationId: number; def: FixtureDef; originalPath: string }>
    }
  >()

  let locId = 1
  for (const def of included) {
    const ext = extname(def.fileName).toLowerCase()
    const origPath = join(sourcesRoot, def.relativePath)
    const digest = sha256(def.content)
    db.prepare(
      'INSERT INTO file_locations (id, source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)'
    ).run(locId, origPath, origPath.toLowerCase(), def.fileName, ext, def.category, now, now)
    const obsRes = db
      .prepare(
        'INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current) VALUES (?, ?, ?, ?, NULL, ?, ?, 1)'
      )
      .run(locId, def.content.byteLength, now, now, now, now)
    db.prepare(
      'INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)'
    ).run(locId, Number(obsRes.lastInsertRowid), digest, def.content.byteLength, now, now)

    const bucket = byHash.get(digest) ?? {
      sha256: digest,
      byteSize: def.content.byteLength,
      ext,
      content: def.content,
      sources: []
    }
    bucket.sources.push({ fileLocationId: locId, def, originalPath: origPath })
    byHash.set(digest, bucket)
    locId += 1
  }

  for (const entry of byHash.values()) {
    const p1 = entry.sha256.slice(0, 2)
    const p2 = entry.sha256.slice(2, 4)
    const relObj = `files/${p1}/${p2}/${entry.sha256}/original${entry.ext}`
    const relMan = `files/${p1}/${p2}/${entry.sha256}/manifest.json`
    const absObj = join(vaultDir, relObj)
    const absMan = join(vaultDir, relMan)
    mkdirSync(dirname(absObj), { recursive: true })
    writeFileSync(absObj, entry.content)
    writeFileSync(
      absMan,
      JSON.stringify(
        {
          formatVersion: 1,
          vaultId,
          sha256: entry.sha256,
          byteSize: entry.byteSize,
          managedCopy: {
            relativePath: relObj,
            fileName: `original${entry.ext}`,
            publishedAtMs: now,
            verifiedSha256: entry.sha256,
            verifiedByteSize: entry.byteSize
          },
          sources: entry.sources.map((s) => ({
            fileLocationId: s.fileLocationId,
            originalPath: s.originalPath,
            fileName: s.def.fileName,
            extension: extname(s.def.fileName).toLowerCase(),
            category: s.def.category,
            recordedFacts: {
              byteSize: s.def.content.byteLength,
              filesystemBirthtimeMs: now,
              filesystemMtimeMs: now
            },
            importResult: {
              verifiedSourceSha256: entry.sha256,
              verifiedSourceByteSize: entry.byteSize
            }
          }))
        },
        null,
        2
      ),
      'utf8'
    )
    db.prepare(
      'INSERT INTO vault_copies (vault_id, sha256, byte_size, relative_path, manifest_relative_path, verified_at_ms, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(vaultId, entry.sha256, entry.byteSize, relObj, relMan, now, now, now)
  }

  db.close()
  return { root, sourcesRoot, profileDir, vaultDir, manifestPath, dbPath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function runCli(
  s: { profileDir: string; vaultDir: string; manifestPath: string; sourcesRoot: string },
  stage: 'initial' | 'incremental' = 'incremental',
  expectedSchema = 35
) {
  const cliScript = resolve('scripts/verify-restored-backup-integrity.mjs')
  return spawnSync(
    process.execPath,
    [
      cliScript,
      '--restored-profile-dir',
      s.profileDir,
      '--restored-vault-dir',
      s.vaultDir,
      '--manifest-path',
      s.manifestPath,
      '--sources-root',
      s.sourcesRoot,
      '--snapshot-stage',
      stage,
      '--expected-schema',
      String(expectedSchema)
    ],
    { encoding: 'utf8' }
  )
}

function runPsWrapper(
  s: { profileDir: string; vaultDir: string; manifestPath: string; sourcesRoot: string },
  stage: 'Initial' | 'Incremental' = 'Incremental',
  expectedSchema = 35
) {
  const psScript = resolve('scripts/verify-restored-backup-integrity.ps1')
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      psScript,
      '-RestoredProfileDir',
      s.profileDir,
      '-RestoredVaultDir',
      s.vaultDir,
      '-ManifestPath',
      s.manifestPath,
      '-SourcesRoot',
      s.sourcesRoot,
      '-SnapshotStage',
      stage,
      '-ExpectedSchema',
      String(expectedSchema)
    ],
    { encoding: 'utf8' }
  )
}

describe('verifyRestoredBackupIntegrity (10 regression cases)', () => {
  it('1. accepts correct initial (7 files / 6 unique) and incremental (9 files / 8 unique) restores', () => {
    const sInit = buildScenario('initial')
    const rInit = verifyRestoredBackupIntegrity({
      restoredProfileDir: sInit.profileDir,
      restoredVaultDir: sInit.vaultDir,
      manifestPath: sInit.manifestPath,
      sourcesRoot: sInit.sourcesRoot,
      snapshotStage: 'initial',
      expectedSchema: 35
    })
    expect(rInit.ok).toBe(true)
    expect(rInit.errors).toEqual([])
    expect(rInit.expectedFileCount).toBe(7)
    expect(rInit.expectedUniqueCopyCount).toBe(6)
    expect(runCli(sInit, 'initial').status).toBe(0)
    if (process.platform === 'win32') expect(runPsWrapper(sInit, 'Initial').status).toBe(0)

    const sInc = buildScenario('incremental')
    const rInc = verifyRestoredBackupIntegrity({
      restoredProfileDir: sInc.profileDir,
      restoredVaultDir: sInc.vaultDir,
      manifestPath: sInc.manifestPath,
      sourcesRoot: sInc.sourcesRoot,
      snapshotStage: 'incremental',
      expectedSchema: 35
    })
    expect(rInc.ok).toBe(true)
    expect(rInc.errors).toEqual([])
    expect(rInc.expectedFileCount).toBe(9)
    expect(rInc.expectedUniqueCopyCount).toBe(8)
    expect(runCli(sInc, 'incremental').status).toBe(0)
    if (process.platform === 'win32') expect(runPsWrapper(sInc, 'Incremental').status).toBe(0)
  })

  it('2. fails wrong schema (34 != 35) and exits nonzero in both Node CLI and PowerShell wrapper', () => {
    const s = buildScenario('incremental', 34)
    const result = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental',
      expectedSchema: 35
    })
    expect(result.ok).toBe(false)
    expect(result.errors.some((e: string) => /schema/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental', 35).status).toBe(1)
    if (process.platform === 'win32') {
      expect(runPsWrapper(s, 'Incremental', 35).status).not.toBe(0)
    }
  })

  it('3. detects missing restored payload file', () => {
    const s = buildScenario('incremental')
    const db = new DatabaseSync(s.dbPath)
    const vc = db.prepare('SELECT relative_path FROM vault_copies LIMIT 1').get() as {
      relative_path: string
    }
    db.close()
    unlinkSync(join(s.vaultDir, vc.relative_path))

    const res = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e: string) => /missing.*payload/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Incremental').status).not.toBe(0)
  })

  it('4. detects corrupted restored payload file (same byte size, flipped byte)', () => {
    const s = buildScenario('incremental')
    const db = new DatabaseSync(s.dbPath)
    const vc = db.prepare('SELECT relative_path FROM vault_copies LIMIT 1').get() as {
      relative_path: string
    }
    db.close()
    const payloadPath = join(s.vaultDir, vc.relative_path)
    const buf = Buffer.from(readFileSync(payloadPath))
    buf[0] = (buf[0] ?? 0) ^ 0xff
    writeFileSync(payloadPath, buf)

    const res = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e: string) => /sha-?256|hash/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Incremental').status).not.toBe(0)
  })

  it('5. detects missing catalog entry', () => {
    const s = buildScenario('incremental')
    const db = new DatabaseSync(s.dbPath)
    try {
      db.exec(
        "PRAGMA foreign_keys = OFF; DELETE FROM hash_observations WHERE file_location_id = 3; DELETE FROM discovery_observations WHERE file_location_id = 3; DELETE FROM file_locations WHERE file_name = 'synth_forest.png';"
      )
    } finally {
      db.close()
    }

    const res = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e: string) => /missing|file_locations/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Incremental').status).not.toBe(0)
  })

  it('6. detects broken catalog reference (dangling FK / missing active hash)', () => {
    const s = buildScenario('incremental')
    const db = new DatabaseSync(s.dbPath)
    db.exec('PRAGMA foreign_keys = OFF; DELETE FROM hash_observations WHERE file_location_id = 3;')
    db.close()

    const res = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e: string) => /hash_observation|missing|reference/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Incremental').status).not.toBe(0)
  })

  it('7. detects unexpected payload file inside restored vault', () => {
    const s = buildScenario('incremental')
    // Legitimate root-level .pv-restore-complete.json marker with matching restoreJobId is allowed
    const marker = JSON.stringify({ restoreJobId: 'job-123', completedAtMs: 1700000001000 })
    writeFileSync(join(s.vaultDir, '.pv-restore-complete.json'), marker, 'utf8')
    writeFileSync(join(s.profileDir, '.pv-restore-complete.json'), marker, 'utf8')
    const okWithMarker = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(okWithMarker.ok).toBe(true)

    const stray = join(s.vaultDir, 'files', 'ff', 'ff', 'unexpected_extra_file.bin')
    mkdirSync(dirname(stray), { recursive: true })
    writeFileSync(stray, Buffer.from('unexpected stray data', 'utf8'))

    const res = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e: string) => /unexpected/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Incremental').status).not.toBe(0)
  })

  it('8. detects modified original synthetic source fixture', () => {
    const s = buildScenario('incremental')
    writeFileSync(
      join(s.sourcesRoot, 'initial', 'synth_receipt.pdf'),
      Buffer.from('%PDF-1.4\nTAMPERED-RECEIPT-999\n', 'utf8')
    )

    const res = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e: string) => /source.*mismatch|modified/i.test(e))).toBe(true)
    expect(runCli(s, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Incremental').status).not.toBe(0)
  })

  it('9. detects incorrect recovery point (initial vs incremental mismatch in both directions)', () => {
    const sInit = buildScenario('initial')
    const wrongInc = verifyRestoredBackupIntegrity({
      restoredProfileDir: sInit.profileDir,
      restoredVaultDir: sInit.vaultDir,
      manifestPath: sInit.manifestPath,
      sourcesRoot: sInit.sourcesRoot,
      snapshotStage: 'incremental'
    })
    expect(wrongInc.ok).toBe(false)
    expect(runCli(sInit, 'incremental').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(sInit, 'Incremental').status).not.toBe(0)

    const sInc = buildScenario('incremental')
    const wrongInit = verifyRestoredBackupIntegrity({
      restoredProfileDir: sInc.profileDir,
      restoredVaultDir: sInc.vaultDir,
      manifestPath: sInc.manifestPath,
      sourcesRoot: sInc.sourcesRoot,
      snapshotStage: 'initial'
    })
    expect(wrongInit.ok).toBe(false)
    expect(runCli(sInc, 'initial').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(sInc, 'Initial').status).not.toBe(0)
  })

  it('10. validates legitimately deduplicated files and rejects broken deduplication sidecar', () => {
    const s = buildScenario('initial')
    const dupHash = sha256(FIXTURES[0]!.content)
    const db = new DatabaseSync(s.dbPath)
    const vc = db
      .prepare('SELECT manifest_relative_path FROM vault_copies WHERE sha256 = ?')
      .get(dupHash) as { manifest_relative_path: string }
    db.close()

    const validRes = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'initial'
    })
    expect(validRes.ok).toBe(true)
    expect(validRes.deduplicatedGroups).toBe(1)
    expect(runCli(s, 'initial').status).toBe(0)

    // Corrupt manifest sidecar by dropping the second deduplicated source reference
    const manPath = join(s.vaultDir, vc.manifest_relative_path)
    const manJson = JSON.parse(readFileSync(manPath, 'utf8'))
    manJson.sources = manJson.sources.slice(0, 1)
    writeFileSync(manPath, JSON.stringify(manJson, null, 2), 'utf8')

    const brokenRes = verifyRestoredBackupIntegrity({
      restoredProfileDir: s.profileDir,
      restoredVaultDir: s.vaultDir,
      manifestPath: s.manifestPath,
      sourcesRoot: s.sourcesRoot,
      snapshotStage: 'initial'
    })
    expect(brokenRes.ok).toBe(false)
    expect(brokenRes.errors.some((e: string) => /dedup|manifest.*source/i.test(e))).toBe(true)
    expect(runCli(s, 'initial').status).toBe(1)
    if (process.platform === 'win32') expect(runPsWrapper(s, 'Initial').status).not.toBe(0)
  })
})
