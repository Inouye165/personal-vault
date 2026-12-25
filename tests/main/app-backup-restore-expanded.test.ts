// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { BackupRestoreError } from '../../src/main/services/backup/errors'
import {
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION } from '../../src/main/services/catalog/migrations'
import {
  HUMAN_RECOGNITION_VERSION,
  PET_RECOGNITION_VERSION
} from '../../src/main/services/people/manifest'
import { SEMANTIC_MODEL_ID } from '../../src/main/services/semantic/manifest'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import {
  cleanupStagedDocumentCopies,
  openCatalogedDocument
} from '../../src/main/services/documents/open-document'
import {
  VideoIdentityService,
  VideoRecoveryService,
  probeVideoWithFfprobe
} from '../../src/main/services/video'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const FFPROBE_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN) && existsSync(FFPROBE_BIN)

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('Milestone 6: Actual Encrypted App Backup & Restore (Expanded Media + Migrations 30–32)', () => {
  const tempRoots: string[] = []
  afterEach(() => {
    while (tempRoots.length > 0) {
      rmSync(tempRoots.pop()!, { recursive: true, force: true })
    }
  })

  it.skipIf(!HAS_REAL_FFMPEG)(
    'backs up and restores real photo, PDF, DOCX, FFmpeg video, recovered copy, Migration 30-32 rows, identities, annotations & collections using real AES-256-GCM backup engine',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'pv-app-bkp-exp-'))
      tempRoots.push(root)
      const profileDir = join(root, 'profile')
      const annotationsDir = join(profileDir, 'annotations')
      const sourceDir = join(root, 'sources')
      const vaultDir = join(root, 'vault')
      const backupDir = join(root, 'backup-repo')
      const restoreRoot = join(root, 'restored')
      mkdirSync(profileDir, { recursive: true })
      mkdirSync(sourceDir, { recursive: true })
      mkdirSync(backupDir, { recursive: true })
      mkdirSync(restoreRoot, { recursive: true })

      const now = Date.UTC(2024, 9, 20)
      const photoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      const pdfBytes = Buffer.from('%PDF-1.4\n% Personal Vault test PDF\n%%EOF\n')
      const docxBytes = Buffer.from('PK\x03\x04synthetic-docx-payload')

      const photoPath = join(sourceDir, 'photo-01.jpg')
      const pdfPath = join(sourceDir, 'doc-01.pdf')
      const docxPath = join(sourceDir, 'doc-02.docx')
      const vidPath = join(sourceDir, 'clip-01.mp4')
      writeFileSync(photoPath, photoBytes)
      writeFileSync(pdfPath, pdfBytes)
      writeFileSync(docxPath, docxBytes)

      const gen = spawnSync(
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
          vidPath
        ],
        { shell: false }
      )
      expect(gen.status).toBe(0)
      const vidBytes = readFileSync(vidPath)

      const photoSha = sha256Hex(photoBytes)
      const pdfSha = sha256Hex(pdfBytes)
      const docxSha = sha256Hex(docxBytes)
      const vidSha = sha256Hex(vidBytes)

      const dbPath = join(profileDir, 'vault-catalog.db')
      const journal = new AnnotationJournal({
        storageDir: annotationsDir,
        sourceRoots: () => [sourceDir],
        vaultPath: () => vaultDir
      })
      await journal.initialize()

      let vidLocId: number
      let vidVaultRel: string
      let recoveredSha: string
      const catalog = CatalogDatabase.open({ catalogPath: dbPath, journal })
      try {
        catalog.persistDiscoveryBatch(sourceDir, [
          {
            originalPath: photoPath,
            fileName: 'photo-01.jpg',
            extension: '.jpg',
            category: 'photo',
            byteSize: photoBytes.length,
            birthtimeMs: now,
            mtimeMs: now,
            discoveredAtMs: now
          },
          {
            originalPath: pdfPath,
            fileName: 'doc-01.pdf',
            extension: '.pdf',
            category: 'document',
            byteSize: pdfBytes.length,
            birthtimeMs: now,
            mtimeMs: now,
            discoveredAtMs: now
          },
          {
            originalPath: docxPath,
            fileName: 'doc-02.docx',
            extension: '.docx',
            category: 'document',
            byteSize: docxBytes.length,
            birthtimeMs: now,
            mtimeMs: now,
            discoveredAtMs: now
          },
          {
            originalPath: vidPath,
            fileName: 'clip-01.mp4',
            extension: '.mp4',
            category: 'photo',
            byteSize: vidBytes.length,
            birthtimeMs: now,
            mtimeMs: now,
            discoveredAtMs: now
          }
        ])

        const locs = catalog.queryFileLocations({ limit: 20 }).items
        const photoLoc = locs.find((l) => l.fileName === 'photo-01.jpg')!
        const pdfLoc = locs.find((l) => l.fileName === 'doc-01.pdf')!
        const docxLoc = locs.find((l) => l.fileName === 'doc-02.docx')!
        const vidLoc = locs.find((l) => l.fileName === 'clip-01.mp4')!
        vidLocId = vidLoc.id

        catalog.recordHashObservationsBatch([
          {
            originalPath: photoPath,
            sha256: photoSha,
            observedByteSize: photoBytes.length,
            observedMtimeMs: photoLoc.filesystemMtimeMs,
            hashedAtMs: now
          },
          {
            originalPath: pdfPath,
            sha256: pdfSha,
            observedByteSize: pdfBytes.length,
            observedMtimeMs: pdfLoc.filesystemMtimeMs,
            hashedAtMs: now
          },
          {
            originalPath: docxPath,
            sha256: docxSha,
            observedByteSize: docxBytes.length,
            observedMtimeMs: docxLoc.filesystemMtimeMs,
            hashedAtMs: now
          },
          {
            originalPath: vidPath,
            sha256: vidSha,
            observedByteSize: vidBytes.length,
            observedMtimeMs: vidLoc.filesystemMtimeMs,
            hashedAtMs: now
          }
        ])

        const db = catalog.getRawDb()
        db.prepare(`UPDATE file_locations SET media_kind = 'video' WHERE id = ?`).run(vidLoc.id)

        const identity = initializeVault({
          vaultPath: vaultDir,
          vaultName: 'Expanded Backup Vault'
        })
        catalog.registerVault({
          vaultId: identity.vaultId,
          vaultPath: vaultDir,
          name: identity.vaultName,
          createdAtMs: identity.createdAtMs
        })

        const importJobId = 'expanded-bkp-import-1'
        const allItems = [
          { loc: photoLoc, sha: photoSha, bytes: photoBytes, cat: 'photo' as const },
          { loc: pdfLoc, sha: pdfSha, bytes: pdfBytes, cat: 'document' as const },
          { loc: docxLoc, sha: docxSha, bytes: docxBytes, cat: 'document' as const },
          { loc: vidLoc, sha: vidSha, bytes: vidBytes, cat: 'photo' as const }
        ]
        catalog.createVaultImportJob({
          jobId: importJobId,
          vaultId: identity.vaultId,
          totalFiles: allItems.length,
          totalBytes: allItems.reduce((a, b) => a + b.bytes.length, 0),
          items: allItems.map((it) => ({
            fileLocationId: it.loc.id,
            discoveryObservationId: it.loc.discoveryObservationId!,
            hashObservationId: catalog.getHashObservationsForFile(it.loc.id).items[0]!.id,
            sha256: it.sha,
            byteSize: it.bytes.length
          }))
        })

        const writeCopy = (item: (typeof allItems)[number]): string => {
          const prefix = item.sha.slice(0, 2)
          const relPath = `files/${prefix}/${item.sha}/${item.loc.fileName}`
          const manifestRel = `files/${prefix}/${item.sha}/manifest.json`
          mkdirSync(join(vaultDir, 'files', prefix, item.sha), { recursive: true })
          writeFileSync(join(vaultDir, relPath), item.bytes)
          const hashObsId = catalog.getHashObservationsForFile(item.loc.id).items[0]!.id
          const copy = catalog.recordVaultCopy({
            vaultId: identity.vaultId,
            sha256: item.sha,
            byteSize: item.bytes.length,
            relativePath: relPath,
            manifestRelativePath: manifestRel,
            verifiedAtMs: now
          })
          const manifest: VaultManifest = {
            formatVersion: 1,
            vaultId: identity.vaultId,
            sha256: item.sha,
            byteSize: item.bytes.length,
            managedCopy: {
              relativePath: relPath,
              fileName: item.loc.fileName,
              publishedAtMs: now,
              verifiedSha256: item.sha,
              verifiedByteSize: item.bytes.length
            },
            sources: [
              {
                fileLocationId: item.loc.id,
                originalPath: item.loc.originalPath,
                fileName: item.loc.fileName,
                extension: item.loc.extension,
                category: item.cat,
                recordedFacts: {
                  byteSize: item.bytes.length,
                  filesystemBirthtimeMs: item.loc.filesystemBirthtimeMs,
                  filesystemMtimeMs: item.loc.filesystemMtimeMs,
                  firstDiscoveredAtMs: item.loc.firstDiscoveredAtMs,
                  lastSeenAtMs: item.loc.lastSeenAtMs,
                  discoveryObservationId: item.loc.discoveryObservationId!,
                  hashObservationId: hashObsId,
                  hashVerifiedAtMs: now
                },
                inferredMetadata: { inferredCaptureTimeMs: null },
                reviewDecisions: { isPreferred: true, duplicateReviewStatus: 'reviewed' },
                importResult: {
                  importJobId,
                  importedAtMs: now,
                  verifiedSourceSha256: item.sha,
                  verifiedSourceByteSize: item.bytes.length,
                  sourceStability: {
                    preCopyMtimeMs: item.loc.filesystemMtimeMs ?? 0,
                    postCopyMtimeMs: item.loc.filesystemMtimeMs ?? 0,
                    preCopyByteSize: item.bytes.length,
                    postCopyByteSize: item.bytes.length
                  }
                }
              }
            ]
          }
          writeVaultManifest(vaultDir, manifest, importJobId)
          catalog.updateVaultImportItem({
            jobId: importJobId,
            fileLocationId: item.loc.id,
            status: 'completed',
            vaultCopyId: copy.id,
            completedAtMs: now
          })
          return relPath
        }

        for (const it of allItems) {
          const rel = writeCopy(it)
          if (it.loc.id === vidLoc.id) vidVaultRel = rel
        }
        catalog.updateVaultImportStatus(importJobId, 'completed')

        // Real FFmpeg recovery record
        const recSvc = new VideoRecoveryService({
          catalog,
          userDataDir: profileDir,
          isPackaged: false
        })
        const recovered = await recSvc.recoverVideo(vidLoc.id, 'remux', 'app-bkp-rec-1')
        expect(recovered.status).toBe('recovered')
        recoveredSha = sha256Hex(readFileSync(recovered.derivedPath!))

        // Annotations + collection + favorite
        const revPhoto = `rev:${photoLoc.discoveryObservationId}:${photoBytes.length}:${photoLoc.filesystemMtimeMs}:${photoSha}`
        catalog.setPhotoAnnotation({
          fileLocationId: photoLoc.id,
          expectedRevision: revPhoto,
          expectedVersion: 0,
          rating: 5,
          flag: 'pick'
        })
        const col = catalog.createCollection({ name: 'Expanded Memories' })
        catalog.addCollectionMember({
          collectionId: col.id,
          fileLocationId: photoLoc.id,
          expectedRevision: revPhoto
        })

        // Seed Migration 30 document_visual_embeddings
        const vec = normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512)
        const vecBuf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
        db.prepare(
          `INSERT INTO document_visual_embeddings (
             file_location_id, discovery_observation_id, content_sha256, content_revision,
             source_kind, page_number, image_ref,
             model_id, model_commit, model_manifest_sha256, preprocessing_version,
             embedding_dimensions, embedding_blob, created_at_ms, is_current
           ) VALUES (?, ?, ?, 'sha', 'pdf_page', 2, 'page:2', ?, 'pinned', 'manifest', 'v1', 512, ?, ?, 1)`
        ).run(pdfLoc.id, pdfLoc.discoveryObservationId!, pdfSha, SEMANTIC_MODEL_ID, vecBuf, now)

        // Seed Migration 31 video_keyframes & Migration 32 video_identity_processing
        db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, frame_index, timestamp_ms,
             embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
           ) VALUES (?, ?, 0, 1000, 512, ?, ?, ?, 1)`
        ).run(vidLoc.id, vidSha, vecBuf, SEMANTIC_MODEL_ID, now)

        db.prepare(
          `INSERT INTO video_identity_processing (
             file_location_id, content_sha256, modality, model_version, status, subjects_found, error_message, processed_at_ms
           ) VALUES (?, ?, 'human', ?, 'completed_no_subjects', 0, NULL, ?),
                    (?, ?, 'pet', ?, 'completed_with_subjects', 1, NULL, ?)`
        ).run(
          vidLoc.id,
          vidSha,
          HUMAN_RECOGNITION_VERSION,
          now,
          vidLoc.id,
          vidSha,
          PET_RECOGNITION_VERSION,
          now
        )

        // Seed shared identity + alias + confirmed video observation
        const peopleRepo = catalog.getPeopleRepository()
        const dobby = peopleRepo.createIdentity({
          kind: 'pet',
          species: 'dog',
          displayName: 'Dobby'
        })
        db.prepare(
          `INSERT INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
           VALUES (?, 'Dobbs', 'dobbs', ?)`
        ).run(dobby.id, now)
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, video_timestamp_ms, subject_kind, species,
             bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, 'sha', 'video', 1000, 'pet', 'dog', 0.1, 0.1, 0.4, 0.4, 'user_manual', ?, 'confirmed', 1, ?, ?)`
        ).run(randomUUID(), vidLoc.id, vidLoc.discoveryObservationId!, vidSha, dobby.id, now, now)
      } finally {
        catalog.close()
      }

      // 1. Run ACTUAL encrypted application backup engine
      const recoverySecret = 'expanded-app-bkp-key-2026'
      const snapshotId = '2026-12-22T08-00-00Z_exp1'
      const backupRes = await runLocalBackup({
        jobId: 'exp-bkp-job-1',
        snapshotId,
        backupRepoDir: backupDir,
        catalogPath: dbPath,
        annotationsDir,
        userDataDir: profileDir,
        sourceRoots: [sourceDir],
        vaultRoots: [vaultDir],
        appVersion: '0.1.0-test',
        recoverySecret,
        encryptionMode: 'aes-256-gcm-v1'
      })
      expect(backupRes.snapshotId).toBe(snapshotId)

      // 2. Make original source directory unavailable
      rmSync(sourceDir, { recursive: true, force: true })
      expect(existsSync(sourceDir)).toBe(false)

      // 3. Wrong recovery key must fail cleanly
      await expect(
        verifyRecoveryPoint({
          backupRepoDir: backupDir,
          snapshotId,
          recoverySecret: 'wrong-key-999'
        })
      ).rejects.toThrow(BackupRestoreError)

      // 4. Correct key verifies cleanly
      const verified = await verifyRecoveryPoint({
        backupRepoDir: backupDir,
        snapshotId,
        recoverySecret
      })
      expect(verified.verifiedObjectCount).toBeGreaterThanOrEqual(4)

      // 5. Restore into a completely fresh isolated profile
      const restoredProfile = join(restoreRoot, 'profile')
      const restoredVault = join(restoreRoot, 'vault')
      await restoreRecoveryPointToIsolatedProfile({
        restoreJobId: 'exp-rst-job-1',
        backupRepoDir: backupDir,
        snapshotId,
        recoverySecret,
        targetProfileDir: restoredProfile,
        targetVaultDir: restoredVault
      })

      // 6. Verify restored video SHA-256 and FFprobe playability
      const restoredVidPath = join(restoredVault, vidVaultRel!)
      expect(existsSync(restoredVidPath)).toBe(true)
      expect(sha256Hex(readFileSync(restoredVidPath))).toBe(vidSha)
      const probe = await probeVideoWithFfprobe(restoredVidPath, FFPROBE_BIN)
      expect(probe?.hasVideoStream).toBe(true)

      // 7. Verify restored catalog schema v32, Migrations 30–32, identity search, annotations & collections
      // Also isolate original profile and original vault to prove zero silent references remain
      const isolatedProfile = `${profileDir}.isolated`
      const isolatedVault = `${vaultDir}.isolated`
      const fsMod = await import('node:fs')
      fsMod.renameSync(profileDir, isolatedProfile)
      fsMod.renameSync(vaultDir, isolatedVault)
      expect(existsSync(profileDir)).toBe(false)
      expect(existsSync(vaultDir)).toBe(false)

      const restoredCatalog = CatalogDatabase.open({
        catalogPath: join(restoredProfile, 'vault-catalog.db')
      })
      try {
        const db = restoredCatalog.getRawDb()
        const maxVer = (
          db.prepare(`SELECT MAX(version) AS v FROM schema_migrations`).get() as { v: number }
        ).v
        expect(maxVer).toBe(CURRENT_SCHEMA_VERSION)

        expect(
          (
            db.prepare(`SELECT COUNT(*) AS cnt FROM document_visual_embeddings`).get() as {
              cnt: number
            }
          ).cnt
        ).toBe(1)
        expect(
          (db.prepare(`SELECT COUNT(*) AS cnt FROM video_keyframes`).get() as { cnt: number }).cnt
        ).toBe(1)
        expect(
          (
            db.prepare(`SELECT COUNT(*) AS cnt FROM video_identity_processing`).get() as {
              cnt: number
            }
          ).cnt
        ).toBe(2)

        const idSvc = new VideoIdentityService(restoredCatalog)
        const hits = idSvc.searchVideosByIdentity({ identityNames: ['Dobbs'] })
        expect(hits).toHaveLength(1)
        expect(hits[0]?.fileLocationId).toBe(vidLocId!)
        expect(hits[0]?.bestTimestampMs).toBe(1000)

        // Restored recovery record MUST NOT point to inaccessible original profile derived-media path
        const recRow = db
          .prepare(
            `SELECT id, derived_path, derived_sha256, status FROM video_recovery_records WHERE source_location_id = ?`
          )
          .get(vidLocId!) as {
          id: number
          derived_path: string | null
          derived_sha256: string
          status: string
        }
        expect(recRow.derived_path).toBeNull()
        expect(recRow.derived_sha256).toBe(recoveredSha!)
        expect(recRow.status).toBe('recovered')

        // Playing/ensuring the restored recovered video automatically regenerates it from the restored vault copy
        const restoredRecSvc = new VideoRecoveryService({
          catalog: restoredCatalog,
          userDataDir: restoredProfile,
          isPackaged: false
        })
        const regenerated = await restoredRecSvc.ensureDerivedCopyAvailable(vidLocId!, recRow.id)
        expect(regenerated).not.toBeNull()
        expect(regenerated!.derivedPath).toBeTruthy()
        expect(regenerated!.derivedPath!.toLowerCase()).toContain(
          join(restoredProfile, 'derived-media').toLowerCase()
        )
        expect(regenerated!.derivedPath!.toLowerCase()).not.toContain(profileDir.toLowerCase())
        expect(existsSync(regenerated!.derivedPath!)).toBe(true)
        const regenProbe = await probeVideoWithFfprobe(regenerated!.derivedPath!, FFPROBE_BIN)
        expect(regenProbe?.hasVideoStream).toBe(true)

        // Restored documents (PDF & DOCX) open cleanly via read-only temp copy from restored vault
        const docLocs = restoredCatalog
          .queryFileLocations({ limit: 20 })
          .items.filter((l) => l.category === 'document')
        expect(docLocs.length).toBeGreaterThanOrEqual(2)
        const launchedPaths: string[] = []
        for (const docLoc of docLocs) {
          const openRes = await openCatalogedDocument(
            restoredCatalog,
            docLoc.id,
            async (p) => {
              launchedPaths.push(p)
              return ''
            },
            async (p) => {
              launchedPaths.push(p)
              return null
            },
            { tempOpenDir: join(restoredProfile, 'temp-doc-open') }
          )
          expect(openRes.error).toBeNull()
        }
        expect(launchedPaths.length).toBe(docLocs.length)
        for (const lp of launchedPaths) {
          expect(existsSync(lp)).toBe(true)
          expect(lp.toLowerCase()).not.toContain(sourceDir.toLowerCase())
        }

        // Staged copies are read-only; a copy edited elsewhere is never overwritten or deleted.
        const firstDoc = docLocs[0]!
        const stagedPath = launchedPaths[0]!
        expect(() => writeFileSync(stagedPath, Buffer.from('x'))).toThrow()
        const pristine = readFileSync(stagedPath)
        chmodSync(stagedPath, 0o600)
        writeFileSync(stagedPath, Buffer.concat([pristine, Buffer.from('USER EDIT')]))
        const reopenPaths: string[] = []
        const reopen = await openCatalogedDocument(
          restoredCatalog,
          firstDoc.id,
          async (p) => {
            reopenPaths.push(p)
            return ''
          },
          async (p) => {
            reopenPaths.push(p)
            return null
          },
          { tempOpenDir: join(restoredProfile, 'temp-doc-open') }
        )
        expect(reopen.error).toBeNull()
        expect(reopenPaths[0]).not.toBe(stagedPath)
        expect(readFileSync(reopenPaths[0]!).equals(pristine)).toBe(true)
        expect(readFileSync(stagedPath).toString('latin1')).toContain('USER EDIT')
        const cleanup = await cleanupStagedDocumentCopies(join(restoredProfile, 'temp-doc-open'), {
          maxAgeMs: 0
        })
        expect(cleanup.keptEdited).toBe(1)
        expect(cleanup.removed).toBeGreaterThanOrEqual(docLocs.length)
        expect(readFileSync(stagedPath).toString('latin1')).toContain('USER EDIT')
        expect(existsSync(reopenPaths[0]!)).toBe(false)

        const colNames = (
          db.prepare(`SELECT name FROM collections`).all() as Array<{ name: string }>
        ).map((c) => c.name)
        expect(colNames).toContain('Expanded Memories')

        // Restore annotations/favorites survived
        const photoRow = restoredCatalog
          .queryFileLocations({ limit: 20 })
          .items.find((l) => l.fileName === 'photo-01.jpg')!
        expect(photoRow.rating).toBe(5)
        expect(photoRow.flag).toBe('pick')
      } finally {
        restoredCatalog.close()
      }

      // 8. Corrupted backup object detection
      const objectsDir = join(backupDir, 'objects')
      if (existsSync(objectsDir)) {
        const firstSub = readdirSync(objectsDir)[0]
        if (firstSub) {
          const objFile = join(objectsDir, firstSub, readdirSync(join(objectsDir, firstSub))[0]!)
          const buf = readFileSync(objFile)
          buf[buf.length - 1] = (buf[buf.length - 1] ?? 0) ^ 0xff
          writeFileSync(objFile, buf)
          await expect(
            verifyRecoveryPoint({ backupRepoDir: backupDir, snapshotId, recoverySecret })
          ).rejects.toThrow()
        }
      }
    },
    90_000
  )
})
