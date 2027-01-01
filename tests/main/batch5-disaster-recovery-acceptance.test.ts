// @vitest-environment node
/**
 * Batch 5 — Comprehensive Backup & Disaster Recovery Acceptance (Section 5)
 *
 * Covers end-to-end recovery when originals and the original vault are unavailable:
 * 1. Local encrypted backup (photos, real playable FFmpeg MP4 video, documents,
 *    ratings, favorites, collections/albums, immutable original metadata,
 *    People & Pets identities + confirmed assignments) -> incremental reuse ->
 *    wrong-key rejection -> cancelled restore -> previous recovery point preserved ->
 *    missing source + missing vault -> full clean restore into a fresh profile ->
 *    independent SHA-256, FFprobe playability, catalog schema/integrity/FK,
 *    file_locations/discovery_observations/hash_observations/vaults/vault_copies,
 *    source file invariance, ratings/favorites/albums/collection_memberships, and
 *    People & Pets confirmed identity_observations.
 * 2. Simulated Google Drive (TEST MODE offline): initial encrypted backup ->
 *    disconnect/expiry/reconnect -> incremental reuse -> wrong-key rejection ->
 *    missing source + missing vault -> full clean restore of snapshot 2 into a
 *    fresh profile -> independent SHA-256 (incl. incremental file), catalog
 *    integrity/FK/vault rebind, and source file invariance verification.
 *
 * Simulated Drive results are strictly labeled simulated and do NOT replace
 * live Google Drive OAuth acceptance.
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { runBackupWithTransport, runLocalBackup } from '../../src/main/services/backup/engine'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import {
  cleanupInterruptedCatalogRecoveryTarget,
  RECOVERY_IN_PROGRESS_MARKER
} from '../../src/main/services/backup/catalog-recovery'
import {
  listRecoveryPoints,
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint,
  verifyRemoteRecoveryPoint
} from '../../src/main/services/backup/restore'
import {
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  SimulatedGoogleDriveService
} from '../../src/main/services/backup/simulated-google-drive'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION } from '../../src/main/services/catalog/migrations'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import type { EnabledTestModeConfig } from '../../src/main/test-mode'
import type { BackupEncryptionKdfParams } from '../../src/shared/validation/backup-schemas'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const FFPROBE_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const HAS_FFMPEG = existsSync(FFMPEG_BIN) && existsSync(FFPROBE_BIN)

const TEST_KDF: BackupEncryptionKdfParams = {
  N: 1024,
  r: 8,
  p: 1,
  keyLenBytes: 32
}

const TEST_SECRET = 'batch5-dr-recovery-secret-2026!'

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeTestModeConfig(rootDir: string): EnabledTestModeConfig {
  return {
    enabled: true,
    label: 'TEST MODE',
    appName: 'Personal Vault TEST',
    rootDir,
    userDataDir: join(rootDir, 'profile'),
    updatesDisabled: true,
    assertPathAllowed(targetPath: string, purpose: string): string {
      const abs = resolve(targetPath)
      const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir
      const normTarget = process.platform === 'win32' ? abs.toLowerCase() : abs
      if (
        normTarget !== normRoot &&
        !normTarget.startsWith(`${normRoot}${process.platform === 'win32' ? '\\' : '/'}`)
      ) {
        throw new Error(`TEST MODE blocked ${purpose}: outside sandbox`)
      }
      return abs
    }
  }
}

interface RichFixture {
  rootDir: string
  userDataDir: string
  catalogPath: string
  annotationsDir: string
  sourceDir: string
  vaultDir: string
  vaultId: string
  backupDir: string
  catalog: CatalogDatabase
  journal: AnnotationJournal
  media: Array<{
    key: string
    fileName: string
    fileLocationId: number
    sourcePath: string
    vaultRelPath: string
    sha256: string
    byteSize: number
    birthtimeMs: number
    mtimeMs: number
  }>
  identityId: string
  collectionId: number
  addExtraFile: (name: string, content: string) => { fileLocationId: number; sha256: string }
}

async function createRichFixture(): Promise<RichFixture> {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pv-b5-dr-')))
  const userDataDir = join(rootDir, 'profile')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'source')
  const vaultDir = join(rootDir, 'vault')
  const backupDir = join(rootDir, 'local-backup')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(annotationsDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const vaultIdentity = initializeVault({
    vaultPath: vaultDir,
    vaultName: 'Batch5 DR Vault'
  })
  const journal = new AnnotationJournal({
    storageDir: annotationsDir,
    sourceRoots: () => [sourceDir],
    vaultPath: () => vaultDir
  })
  await journal.initialize()
  const catalog = CatalogDatabase.open({ catalogPath, journal })
  catalog.registerVault({
    vaultId: vaultIdentity.vaultId,
    vaultPath: vaultDir,
    name: vaultIdentity.vaultName,
    createdAtMs: vaultIdentity.createdAtMs
  })
  const src = catalog.registerSource(sourceDir)
  const db = catalog.getRawDb()
  const now = Date.UTC(2026, 6, 15, 12, 0, 0)

  const manifestEntries: Array<{
    fileName: string
    sha: string
    bytes: Buffer
    payloadRel: string
    locId: number
    obsId: number
    hashObsId: number
    srcPath: string
    ext: string
    category: 'photo' | 'document'
    st: ReturnType<typeof statSync>
  }> = []
  const media: RichFixture['media'] = []

  const registerItem = (params: {
    key: string
    fileName: string
    ext: string
    category: 'photo' | 'document'
    mediaKind: 'photo' | 'video' | 'document'
    bytes: Buffer
  }) => {
    const srcPath = join(sourceDir, params.fileName)
    writeFileSync(srcPath, params.bytes)
    const st = statSync(srcPath)
    const sha = sha256Hex(params.bytes)
    const prefix = sha.slice(0, 2)
    const vaultRelPath = `files/${prefix}/${sha}/${params.fileName}`
    const manifestRelPath = `files/${prefix}/${sha}/manifest.json`
    const vaultFileDir = join(vaultDir, 'files', prefix, sha)
    mkdirSync(vaultFileDir, { recursive: true })
    writeFileSync(join(vaultFileDir, params.fileName), params.bytes)

    const locId = Number(
      db
        .prepare(
          `INSERT INTO file_locations (
             source_id, original_path, normalized_path, file_name, extension, category, media_kind,
             created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          src.id,
          srcPath,
          srcPath.toLowerCase(),
          params.fileName,
          params.ext,
          params.category,
          params.mediaKind,
          now,
          now
        ).lastInsertRowid
    )
    const obsId = Number(
      db
        .prepare(
          `INSERT INTO discovery_observations (
             file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
             observed_at_ms, last_seen_at_ms, is_current
           ) VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run(locId, st.size, st.birthtimeMs, st.mtimeMs, now, now).lastInsertRowid
    )
    const hashObsId = Number(
      db
        .prepare(
          `INSERT INTO hash_observations (
             file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms,
             hashed_at_ms, is_active
           ) VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run(locId, obsId, sha, st.size, st.mtimeMs, now).lastInsertRowid
    )

    const manifest: VaultManifest = {
      formatVersion: 1,
      vaultId: vaultIdentity.vaultId,
      sha256: sha,
      byteSize: st.size,
      managedCopy: {
        relativePath: vaultRelPath,
        fileName: params.fileName,
        publishedAtMs: now,
        verifiedSha256: sha,
        verifiedByteSize: st.size
      },
      sources: [
        {
          fileLocationId: locId,
          originalPath: srcPath,
          fileName: params.fileName,
          extension: params.ext,
          category: params.category,
          recordedFacts: {
            byteSize: st.size,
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
            importJobId: 'b5-dr-import',
            importedAtMs: now,
            verifiedSourceSha256: sha,
            verifiedSourceByteSize: st.size,
            sourceStability: {
              preCopyMtimeMs: st.mtimeMs,
              postCopyMtimeMs: st.mtimeMs,
              preCopyByteSize: st.size,
              postCopyByteSize: st.size
            }
          }
        }
      ]
    }
    writeVaultManifest(vaultDir, manifest, 'b5-dr-import')

    db.prepare(
      `INSERT INTO vault_copies (
         vault_id, sha256, byte_size, relative_path, manifest_relative_path,
         verified_at_ms, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(vaultIdentity.vaultId, sha, st.size, vaultRelPath, manifestRelPath, now, now, now)

    manifestEntries.push({
      fileName: params.fileName,
      sha,
      bytes: params.bytes,
      payloadRel: vaultRelPath,
      locId,
      obsId,
      hashObsId,
      srcPath,
      ext: params.ext,
      category: params.category,
      st
    })

    const item = {
      key: params.key,
      fileName: params.fileName,
      fileLocationId: locId,
      sourcePath: srcPath,
      vaultRelPath,
      sha256: sha,
      byteSize: st.size,
      birthtimeMs: st.birthtimeMs,
      mtimeMs: st.mtimeMs
    }
    media.push(item)
    return { item, obsId }
  }

  // 1. Photo (JPEG)
  const photoBuf = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 64, g: 140, b: 220 } }
  })
    .jpeg({ quality: 90 })
    .toBuffer()
  const { item: photo, obsId: photoObsId } = registerItem({
    key: 'photo',
    fileName: 'dobby_park.jpg',
    ext: '.jpg',
    category: 'photo',
    mediaKind: 'photo',
    bytes: photoBuf
  })

  // 2. Document (TXT)
  const docBuf = Buffer.from('Family vacation checklist and cabin directions for summer 2026.\n')
  registerItem({
    key: 'doc',
    fileName: 'vacation_checklist.txt',
    ext: '.txt',
    category: 'document',
    mediaKind: 'document',
    bytes: docBuf
  })

  // 3. Real playable video (MP4 via FFmpeg when available)
  if (HAS_FFMPEG) {
    const tmpMp4 = join(rootDir, '_gen_clip.mp4')
    const r = spawnSync(
      FFMPEG_BIN,
      [
        '-y',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=320x240:rate=15',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        tmpMp4
      ],
      { shell: false }
    )
    expect(r.status).toBe(0)
    const mp4Buf = readFileSync(tmpMp4)
    rmSync(tmpMp4, { force: true })
    registerItem({
      key: 'video',
      fileName: 'beach_wave.mp4',
      ext: '.mp4',
      category: 'photo',
      mediaKind: 'video',
      bytes: mp4Buf
    })
  }

  // Ratings, favorites (flag='pick'), and album/collection on photo
  db.prepare(
    `INSERT INTO photo_annotations (
       file_location_id, discovery_observation_id, content_sha256, rating, flag,
       version, is_current, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, 5, 'pick', 1, 1, ?, ?)`
  ).run(photo.fileLocationId, photoObsId, photo.sha256, now, now)

  const collectionId = Number(
    db
      .prepare(
        `INSERT INTO collections (name, normalized_name, created_at_ms, updated_at_ms)
         VALUES ('Summer Favorites', 'summer favorites', ?, ?)`
      )
      .run(now, now).lastInsertRowid
  )
  db.prepare(
    `INSERT INTO collection_memberships (
       collection_id, file_location_id, discovery_observation_id, content_sha256,
       is_current, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, 1, ?, ?)`
  ).run(collectionId, photo.fileLocationId, photoObsId, photo.sha256, now, now)

  // People & Pets confirmed identity + confirmed observation on photo
  const identityId = randomUUID()
  db.prepare(
    `INSERT INTO identities (
       id, kind, species, display_name, normalized_name, is_named, created_at_ms, updated_at_ms
     ) VALUES (?, 'pet', 'dog', 'Dobby', 'dobby', 1, ?, ?)`
  ).run(identityId, now, now)
  db.prepare(
    `INSERT INTO identity_observations (
       id, file_location_id, discovery_observation_id, content_sha256, content_revision,
       media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
       detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, 'b5-dr', 'photo', 'pet', 'dog', 0.1, 0.1, 0.4, 0.4,
       'user_manual', ?, 'confirmed', 1, ?, ?)`
  ).run(randomUUID(), photo.fileLocationId, photoObsId, photo.sha256, identityId, now, now)

  const addExtraFile = (name: string, content: string) => {
    const { item } = registerItem({
      key: name,
      fileName: name,
      ext: '.txt',
      category: 'document',
      mediaKind: 'document',
      bytes: Buffer.from(content, 'utf8')
    })
    return { fileLocationId: item.fileLocationId, sha256: item.sha256 }
  }

  return {
    rootDir,
    userDataDir,
    catalogPath,
    annotationsDir,
    sourceDir,
    vaultDir,
    vaultId: vaultIdentity.vaultId,
    backupDir,
    catalog,
    journal,
    media,
    identityId,
    collectionId,
    addExtraFile
  }
}

function countFilesRecursively(dirPath: string): number {
  if (!existsSync(dirPath)) return 0
  let count = 0
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const abs = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      count += countFilesRecursively(abs)
    } else {
      count += 1
    }
  }
  return count
}

function makeSnapshotId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  return `${ts}_${randomUUID().slice(0, 8)}`
}

describe('Batch 5 — Disaster Recovery Acceptance (Local Encrypted + Simulated Google Drive)', () => {
  const dirs: string[] = []
  const catalogs: CatalogDatabase[] = []
  afterEach(() => {
    for (const c of catalogs.splice(0)) {
      try {
        c.close()
      } catch {
        // already closed
      }
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('restores complete library into fresh profile when originals and original vault are unavailable', async () => {
    const fix = await createRichFixture()
    dirs.push(fix.rootDir)
    catalogs.push(fix.catalog)

    // 1. Initial encrypted backup
    const snap1 = makeSnapshotId()
    const job1 = await runLocalBackup({
      jobId: randomUUID(),
      snapshotId: snap1,
      backupRepoDir: fix.backupDir,
      catalogPath: fix.catalogPath,
      annotationsDir: fix.annotationsDir,
      userDataDir: fix.userDataDir,
      sourceRoots: [fix.sourceDir],
      vaultRoots: [fix.vaultDir],
      appVersion: '0.1.4-test',
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })
    const repoId = job1.repositoryId

    // 2. Incremental backup after adding 1 new document (must reuse previous chunks)
    fix.addExtraFile('later_note.txt', 'Added after snapshot 1.\n')
    const snap2 = makeSnapshotId()
    const job2 = await runLocalBackup({
      jobId: randomUUID(),
      snapshotId: snap2,
      backupRepoDir: fix.backupDir,
      catalogPath: fix.catalogPath,
      annotationsDir: fix.annotationsDir,
      userDataDir: fix.userDataDir,
      sourceRoots: [fix.sourceDir],
      vaultRoots: [fix.vaultDir],
      appVersion: '0.1.4-test',
      expectedRepositoryId: repoId,
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })
    expect(job2.reusedChunkCount).toBeGreaterThan(0)

    // 3. Wrong recovery key must fail closed
    await expect(
      verifyRecoveryPoint({
        backupRepoDir: fix.backupDir,
        snapshotId: snap2,
        recoverySecret: 'completely-wrong-recovery-key',
        expectedRepositoryId: repoId
      })
    ).rejects.toThrow(/key|unlock|decrypt|passphrase/i)

    // 4. Cancelled restore leaves target clean and preserves healthy recovery points
    const cancelTarget = join(fix.rootDir, 'cancelled-restore')
    mkdirSync(cancelTarget, { recursive: true })
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    await expect(
      restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: fix.backupDir,
        snapshotId: snap2,
        targetProfileDir: join(cancelTarget, 'profile'),
        targetVaultDir: join(cancelTarget, 'vault'),
        recoverySecret: TEST_SECRET,
        expectedRepositoryId: repoId,
        signal: abortCtrl.signal
      })
    ).rejects.toThrow(/cancel/i)
    expect(countFilesRecursively(cancelTarget)).toBe(0)

    const pts = listRecoveryPoints(fix.backupDir, { expectedRepositoryId: repoId })
    expect(pts.recoveryPoints.map((p) => p.snapshotId)).toContain(snap1)
    expect(pts.recoveryPoints.map((p) => p.snapshotId)).toContain(snap2)

    // 5. Simulate total disaster: close catalog, move away BOTH source AND original vault!
    fix.catalog.close()
    const hiddenSource = join(fix.rootDir, '_unavailable_source')
    const hiddenVault = join(fix.rootDir, '_unavailable_vault')
    renameSync(fix.sourceDir, hiddenSource)
    renameSync(fix.vaultDir, hiddenVault)
    expect(existsSync(fix.sourceDir)).toBe(false)
    expect(existsSync(fix.vaultDir)).toBe(false)

    // 6. Full clean restore into brand-new profile & vault
    const restoredProfile = join(fix.rootDir, 'restored', 'profile')
    const restoredVault = join(fix.rootDir, 'restored', 'vault')
    const restoreRes = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fix.backupDir,
      snapshotId: snap2,
      targetProfileDir: restoredProfile,
      targetVaultDir: restoredVault,
      recoverySecret: TEST_SECRET,
      expectedRepositoryId: repoId
    })
    expect(restoreRes.verifiedFileCount).toBeGreaterThanOrEqual(fix.media.length)

    // 7. Independently verify every restored vault payload SHA-256
    for (const item of fix.media) {
      const restoredPath = join(restoredVault, item.vaultRelPath)
      expect(existsSync(restoredPath), `Missing restored ${item.fileName}`).toBe(true)
      const buf = readFileSync(restoredPath)
      expect(sha256Hex(buf)).toBe(item.sha256)
      expect(buf.length).toBe(item.byteSize)
      if (item.key === 'video' && HAS_FFMPEG) {
        const probe = spawnSync(
          FFPROBE_BIN,
          [
            '-v',
            'error',
            '-show_entries',
            'format=duration',
            '-of',
            'default=noprint_wrappers=1:nokey=1',
            restoredPath
          ],
          { encoding: 'utf8', shell: false }
        )
        expect(probe.status).toBe(0)
        expect(Number(probe.stdout.trim())).toBeGreaterThan(1.5)
      }
    }

    // 8. Verify restored SQLite catalog schema, integrity, FKs, immutable facts, vault rebind, ratings/favorites, albums, People & Pets, and source invariance
    const rDb = new DatabaseSync(join(restoredProfile, 'vault-catalog.db'), { readOnly: true })
    try {
      expect(rDb.prepare('PRAGMA integrity_check;').get()?.integrity_check).toBe('ok')
      expect(rDb.prepare('PRAGMA foreign_key_check;').all()).toEqual([])
      const schemaVer = Number(
        rDb.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v ?? 0
      )
      expect(schemaVer).toBe(CURRENT_SCHEMA_VERSION)

      const vaultRow = rDb
        .prepare('SELECT vault_id, vault_path FROM vaults WHERE vault_id = ?')
        .get(fix.vaultId) as { vault_id: string; vault_path: string }
      expect(vaultRow.vault_id).toBe(fix.vaultId)
      expect(resolve(vaultRow.vault_path).toLowerCase()).toBe(resolve(restoredVault).toLowerCase())

      const photoItem = fix.media.find((m) => m.key === 'photo')!
      let restoredPhotoLocId = -1
      for (const item of fix.media) {
        const loc = rDb
          .prepare('SELECT id, original_path, file_name FROM file_locations WHERE id = ?')
          .get(item.fileLocationId) as { id: number; original_path: string; file_name: string }
        expect(loc).toEqual({
          id: item.fileLocationId,
          original_path: item.sourcePath,
          file_name: item.fileName
        })
        if (item.key === 'photo') restoredPhotoLocId = loc.id

        const disc = rDb
          .prepare(
            `SELECT byte_size, filesystem_birthtime_ms, filesystem_mtime_ms
             FROM discovery_observations
             WHERE file_location_id = ? AND is_current = 1`
          )
          .get(item.fileLocationId) as {
          byte_size: number
          filesystem_birthtime_ms: number
          filesystem_mtime_ms: number
        }
        expect(disc.byte_size).toBe(item.byteSize)
        expect(Math.abs(disc.filesystem_birthtime_ms - item.birthtimeMs)).toBeLessThanOrEqual(1)
        expect(Math.abs(disc.filesystem_mtime_ms - item.mtimeMs)).toBeLessThanOrEqual(1)

        const hash = rDb
          .prepare(
            `SELECT sha256, observed_byte_size FROM hash_observations
             WHERE file_location_id = ? AND is_active = 1`
          )
          .get(item.fileLocationId) as { sha256: string; observed_byte_size: number }
        expect(hash).toEqual({ sha256: item.sha256, observed_byte_size: item.byteSize })

        const vc = rDb
          .prepare(
            `SELECT sha256, byte_size, relative_path FROM vault_copies
             WHERE vault_id = ? AND sha256 = ?`
          )
          .get(fix.vaultId, item.sha256) as {
          sha256: string
          byte_size: number
          relative_path: string
        }
        expect(vc).toEqual({
          sha256: item.sha256,
          byte_size: item.byteSize,
          relative_path: item.vaultRelPath
        })

        // Original source file (moved to hiddenSource) remains untouched
        const hiddenPath = join(hiddenSource, item.fileName)
        expect(existsSync(hiddenPath)).toBe(true)
        const hiddenStat = statSync(hiddenPath)
        expect(hiddenStat.size).toBe(item.byteSize)
        expect(Math.abs(hiddenStat.mtimeMs - item.mtimeMs)).toBeLessThanOrEqual(1)
        expect(sha256Hex(readFileSync(hiddenPath))).toBe(item.sha256)
      }

      const ann = rDb
        .prepare('SELECT rating, flag FROM photo_annotations WHERE is_current = 1')
        .get() as { rating: number; flag: string }
      expect(ann).toEqual({ rating: 5, flag: 'pick' })

      const album = rDb
        .prepare('SELECT name FROM collections WHERE id = ?')
        .get(fix.collectionId) as { name: string }
      expect(album?.name).toBe('Summer Favorites')

      const membership = rDb
        .prepare(
          `SELECT collection_id, file_location_id, content_sha256
           FROM collection_memberships
           WHERE collection_id = ? AND is_current = 1`
        )
        .get(fix.collectionId) as {
        collection_id: number
        file_location_id: number
        content_sha256: string
      }
      expect(membership).toEqual({
        collection_id: fix.collectionId,
        file_location_id: restoredPhotoLocId,
        content_sha256: photoItem.sha256
      })

      const identity = rDb
        .prepare('SELECT display_name, species FROM identities WHERE id = ?')
        .get(fix.identityId) as { display_name: string; species: string }
      expect(identity).toEqual({ display_name: 'Dobby', species: 'dog' })

      const obs = rDb
        .prepare(
          `SELECT assignment_state, identity_id, file_location_id, content_sha256
           FROM identity_observations
           WHERE identity_id = ? AND is_active = 1`
        )
        .get(fix.identityId) as {
        assignment_state: string
        identity_id: string
        file_location_id: number
        content_sha256: string
      }
      expect(obs).toEqual({
        assignment_state: 'confirmed',
        identity_id: fix.identityId,
        file_location_id: restoredPhotoLocId,
        content_sha256: photoItem.sha256
      })
    } finally {
      rDb.close()
    }
  }, 60_000)

  it('simulated Google Drive (TEST MODE offline): encrypted backup, disconnect/expiry/reconnect, incremental reuse, wrong-key rejection, and clean restore', async () => {
    const fix = await createRichFixture()
    dirs.push(fix.rootDir)
    catalogs.push(fix.catalog)
    const testCfg = makeTestModeConfig(fix.rootDir)
    const sim = new SimulatedGoogleDriveService({ testModeConfig: testCfg })
    await sim.connect()
    const folder = await sim.createFolder('B5 Simulated DR Test')

    const makeTransport = () =>
      new GoogleDriveTransport({
        rootFolderId: folder.id,
        apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
        uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
        fetchFn: sim.createFetch(),
        getAccessToken: () => sim.getAccessToken(),
        onAuthExpired: () => sim.simulateTokenExpiry()
      })

    // 1. Initial simulated Drive encrypted backup
    const snap1 = makeSnapshotId()
    const job1 = await runBackupWithTransport({
      jobId: randomUUID(),
      snapshotId: snap1,
      catalogPath: fix.catalogPath,
      annotationsDir: fix.annotationsDir,
      userDataDir: fix.userDataDir,
      sourceRoots: [fix.sourceDir],
      vaultRoots: [fix.vaultDir],
      appVersion: '0.1.4-test',
      transport: makeTransport(),
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })
    const repoId = job1.repositoryId

    // 2. Simulate full disconnect + reconnect, then token expiry + reconnect
    sim.disconnect()
    expect(sim.getStatus().status).toBe('disconnected')
    await sim.connect()
    expect(sim.getStatus().status).toBe('connected')

    sim.simulateTokenExpiry()
    expect(['expired', 'needs_reconnect', 'disconnected']).toContain(sim.getStatus().status)
    await sim.connect()
    expect(sim.getStatus().status).toBe('connected')

    // 3. Incremental simulated Drive backup
    const incrementalFile = fix.addExtraFile('drive_incremental.txt', 'Uploaded after reconnect.\n')
    const snap2 = makeSnapshotId()
    const job2 = await runBackupWithTransport({
      jobId: randomUUID(),
      snapshotId: snap2,
      catalogPath: fix.catalogPath,
      annotationsDir: fix.annotationsDir,
      userDataDir: fix.userDataDir,
      sourceRoots: [fix.sourceDir],
      vaultRoots: [fix.vaultDir],
      appVersion: '0.1.4-test',
      expectedRepositoryId: repoId,
      transport: makeTransport(),
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })
    expect(job2.reusedChunkCount).toBeGreaterThan(0)

    // 4. Wrong recovery key must fail closed on simulated Drive
    await expect(
      verifyRemoteRecoveryPoint({
        transport: makeTransport(),
        snapshotId: snap2,
        recoverySecret: 'completely-wrong-drive-recovery-key',
        expectedRepositoryId: repoId
      })
    ).rejects.toThrow(/key|unlock|decrypt|passphrase/i)

    // 5. Simulate total disaster: close catalog and move away BOTH source and original vault
    fix.catalog.close()
    const hiddenSource = join(fix.rootDir, '_drive_unavailable_source')
    const hiddenVault = join(fix.rootDir, '_drive_unavailable_vault')
    renameSync(fix.sourceDir, hiddenSource)
    renameSync(fix.vaultDir, hiddenVault)
    expect(existsSync(fix.sourceDir)).toBe(false)
    expect(existsSync(fix.vaultDir)).toBe(false)

    // 6. Verify & restore Snapshot 2 cleanly from simulated Drive into fresh profile
    const restoredProfile = join(fix.rootDir, 'drive-restored', 'profile')
    const restoredVault = join(fix.rootDir, 'drive-restored', 'vault')
    const res = await restoreRemoteRecoveryPointToIsolatedProfile({
      snapshotId: snap2,
      targetProfileDir: restoredProfile,
      targetVaultDir: restoredVault,
      transport: makeTransport(),
      recoverySecret: TEST_SECRET,
      expectedRepositoryId: repoId
    })
    expect(res.verifiedFileCount).toBeGreaterThanOrEqual(fix.media.length)
    for (const item of fix.media) {
      const p = join(restoredVault, item.vaultRelPath)
      expect(existsSync(p), `Missing restored ${item.fileName}`).toBe(true)
      expect(sha256Hex(readFileSync(p))).toBe(item.sha256)

      const hiddenPath = join(hiddenSource, item.fileName)
      expect(existsSync(hiddenPath)).toBe(true)
      const hiddenStat = statSync(hiddenPath)
      expect(hiddenStat.size).toBe(item.byteSize)
      expect(Math.abs(hiddenStat.mtimeMs - item.mtimeMs)).toBeLessThanOrEqual(1)
      expect(sha256Hex(readFileSync(hiddenPath))).toBe(item.sha256)
    }
    const incrementalItem = fix.media.find((m) => m.fileName === 'drive_incremental.txt')!
    expect(incrementalItem.sha256).toBe(incrementalFile.sha256)

    // 7. Verify restored Drive catalog integrity, FKs, schema version, and vault rebind
    const dDb = new DatabaseSync(join(restoredProfile, 'vault-catalog.db'), { readOnly: true })
    try {
      expect(dDb.prepare('PRAGMA integrity_check;').get()?.integrity_check).toBe('ok')
      expect(dDb.prepare('PRAGMA foreign_key_check;').all()).toEqual([])
      const schemaVer = Number(
        dDb.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v ?? 0
      )
      expect(schemaVer).toBe(CURRENT_SCHEMA_VERSION)
      const vaultRow = dDb
        .prepare('SELECT vault_id, vault_path FROM vaults WHERE vault_id = ?')
        .get(fix.vaultId) as { vault_id: string; vault_path: string }
      expect(vaultRow.vault_id).toBe(fix.vaultId)
      expect(resolve(vaultRow.vault_path).toLowerCase()).toBe(resolve(restoredVault).toLowerCase())
      const incVc = dDb
        .prepare('SELECT sha256, byte_size FROM vault_copies WHERE vault_id = ? AND sha256 = ?')
        .get(fix.vaultId, incrementalFile.sha256) as { sha256: string; byte_size: number }
      expect(incVc).toEqual({
        sha256: incrementalFile.sha256,
        byte_size: incrementalItem.byteSize
      })
    } finally {
      dDb.close()
    }
  }, 60_000)

  it('preserves unrelated foreign catalog DB when RECOVERY_IN_PROGRESS_MARKER has unverified ino=0 ownership metadata', async () => {
    const fix = await createRichFixture()
    dirs.push(fix.rootDir)
    catalogs.push(fix.catalog)
    const snapId = makeSnapshotId()
    await runLocalBackup({
      jobId: randomUUID(),
      snapshotId: snapId,
      backupRepoDir: fix.backupDir,
      catalogPath: fix.catalogPath,
      annotationsDir: fix.annotationsDir,
      userDataDir: fix.userDataDir,
      sourceRoots: [fix.sourceDir],
      vaultRoots: [fix.vaultDir],
      appVersion: '0.1.4-test',
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })

    // Simulate an interrupted exclusive_copy restore on FAT32/exFAT/SMB where ino === '0'
    // alongside a pre-existing unrelated vault-catalog.db — cleanup MUST preserve the foreign DB.
    const interruptedProfile = join(fix.rootDir, 'interrupted-fat32', 'profile')
    mkdirSync(interruptedProfile, { recursive: true })
    const foreignDbPath = join(interruptedProfile, 'vault-catalog.db')
    const foreignBytes = Buffer.from('FOREIGN-USER-CATALOG-DO-NOT-DELETE')
    writeFileSync(foreignDbPath, foreignBytes)
    const jobId = randomUUID()
    writeFileSync(
      join(interruptedProfile, RECOVERY_IN_PROGRESS_MARKER),
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_recovery_in_progress_v1',
        recoveryJobId: jobId,
        vaultId: fix.vaultId,
        sourceVaultDir: fix.vaultDir,
        targetProfileDir: interruptedProfile,
        startedAtMs: Date.now(),
        publishMethod: 'exclusive_copy',
        stagedCatalogSha256: null,
        publishedFileIdentity: { dev: '0', ino: '0' }
      }),
      'utf8'
    )

    await cleanupInterruptedCatalogRecoveryTarget({
      targetProfileDir: interruptedProfile,
      expectedRecoveryJobId: jobId
    })
    expect(existsSync(foreignDbPath)).toBe(true)
    expect(readFileSync(foreignDbPath).equals(foreignBytes)).toBe(true)
    expect(existsSync(join(interruptedProfile, RECOVERY_IN_PROGRESS_MARKER))).toBe(false)

    // Meanwhile the prior backup recovery point remains 100% intact and restores cleanly into a fresh profile.
    fix.catalog.close()
    const freshProfile = join(fix.rootDir, 'retry-fresh', 'profile')
    const freshVault = join(fix.rootDir, 'retry-fresh', 'vault')
    const restored = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fix.backupDir,
      snapshotId: snapId,
      targetProfileDir: freshProfile,
      targetVaultDir: freshVault,
      recoverySecret: TEST_SECRET
    })
    expect(restored.verifiedFileCount).toBeGreaterThanOrEqual(fix.media.length)
  }, 60_000)

  it('splits multi-megabyte payloads into chunks well below FAT32 4 GiB max file size boundary', async () => {
    const fix = await createRichFixture()
    dirs.push(fix.rootDir)
    catalogs.push(fix.catalog)
    // Add a deterministic 4.5 MiB payload so multi-chunk splitting is genuinely exercised (> 4 MiB chunk size).
    const largeBytes = Buffer.alloc(4.5 * 1024 * 1024, 0x37)
    fix.addExtraFile('large_multi_chunk.bin', largeBytes.toString('latin1'))
    const snapId = makeSnapshotId()
    await runLocalBackup({
      jobId: randomUUID(),
      snapshotId: snapId,
      backupRepoDir: fix.backupDir,
      catalogPath: fix.catalogPath,
      annotationsDir: fix.annotationsDir,
      userDataDir: fix.userDataDir,
      sourceRoots: [fix.sourceDir],
      vaultRoots: [fix.vaultDir],
      appVersion: '0.1.4-test',
      encryptionMode: 'aes-256-gcm-v1',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF
    })
    const FAT32_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024 - 1
    let maxObjectBytes = 0
    let chunkCount = 0
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, ent.name)
        if (ent.isDirectory()) walk(abs)
        else if (ent.isFile()) {
          maxObjectBytes = Math.max(maxObjectBytes, statSync(abs).size)
          if (ent.name.endsWith('.pvchunk')) chunkCount += 1
        }
      }
    }
    walk(fix.backupDir)
    expect(chunkCount).toBeGreaterThanOrEqual(2)
    expect(maxObjectBytes).toBeGreaterThan(0)
    expect(maxObjectBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(maxObjectBytes).toBeLessThan(FAT32_MAX_FILE_BYTES)
    fix.catalog.close()
  }, 60_000)
})
