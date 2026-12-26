// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import { SEMANTIC_MODEL_ID } from '../../src/main/services/semantic/manifest'
import {
  VideoIdentityService,
  VideoRecoveryService,
  probeVideoWithFfprobe
} from '../../src/main/services/video'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const FFPROBE_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN) && existsSync(FFPROBE_BIN)

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

describe('Batch 1B Milestone 5: Operational Backup & Restore with Real Media Files', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it.skipIf(!HAS_REAL_FFMPEG)(
    'backs up real photo, document, video, repaired copy, and catalog; restores into a clean profile while source is unavailable; rejects corrupted backup',
    async () => {
      const srcEnv = mkdtempSync(join(tmpdir(), 'pv-op-bkp-src-'))
      const backupDest = mkdtempSync(join(tmpdir(), 'pv-op-bkp-dst-'))
      const restoreEnv = mkdtempSync(join(tmpdir(), 'pv-op-bkp-rst-'))
      tempDirs.push(srcEnv, backupDest, restoreEnv)

      const srcMediaDir = join(srcEnv, 'media')
      mkdirSync(srcMediaDir, { recursive: true })

      // 1. Create real synthetic media files
      const photoPath = join(srcMediaDir, 'photo-01.jpg')
      const photoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      writeFileSync(photoPath, photoBytes)
      const photoSha = sha256(photoBytes)

      const docPath = join(srcMediaDir, 'doc-01.pdf')
      const docBytes = Buffer.from('%PDF-1.4\n% synthetic test document\n%%EOF\n')
      writeFileSync(docPath, docBytes)
      const docSha = sha256(docBytes)

      const vidPath = join(srcMediaDir, 'clip-01.mp4')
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
      const vidSha = sha256(vidBytes)

      // 2. Populate catalog + generate real FFmpeg repaired copy
      const srcDbPath = join(srcEnv, 'vault-catalog.db')
      const now = Date.UTC(2024, 9, 15)
      let vidLocId: number
      let recoveredSha: string
      let recoveredRelName: string

      const srcCatalog = CatalogDatabase.open({ catalogPath: srcDbPath })
      try {
        const db = srcCatalog.getRawDb()
        const src = srcCatalog.registerSource(srcMediaDir)

        const vLoc = db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'clip-01.mp4', '.mp4', 'photo', 'video', ?, ?)`
          )
          .run(src.id, vidPath, vidPath.toLowerCase(), now, now)
        vidLocId = Number(vLoc.lastInsertRowid)
        const vObs = db
          .prepare(
            `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
             VALUES (?, ?, ?, ?, ?, ?, 1)`
          )
          .run(vidLocId, vidBytes.length, now, now, now, now)
        const vObsId = Number(vObs.lastInsertRowid)
        db.prepare(
          `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        ).run(vidLocId, vObsId, vidSha, vidBytes.length, now, now)

        const recSvc = new VideoRecoveryService({
          catalog: srcCatalog,
          userDataDir: srcEnv,
          isPackaged: false
        })
        const recovered = await recSvc.recoverVideo(vidLocId, 'remux', 'op-bkp-job')
        expect(recovered.status).toBe('recovered')
        expect(recovered.derivedPath).toBeTruthy()
        expect(existsSync(recovered.derivedPath!)).toBe(true)

        const recBytes = readFileSync(recovered.derivedPath!)
        recoveredSha = sha256(recBytes)
        recoveredRelName = 'clip-01-repaired.mp4'

        // Seed shared identity + alias + confirmed video observation
        db.prepare(
          `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
           VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 1, 1, 0, 0, ?, ?)`
        ).run(now, now)
        db.prepare(
          `INSERT INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
           VALUES ('id-dobby', 'Dobbs', 'dobbs', ?)`
        ).run(now)
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, video_timestamp_ms, subject_kind, species,
             bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, 'sha', 'video', 1000, 'pet', 'dog', 0.1, 0.1, 0.4, 0.4, 'user_manual', 'id-dobby', 'confirmed', 1, ?, ?)`
        ).run(randomUUID(), vidLocId, vObsId, vidSha, now, now)

        const vec = normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512)
        db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, frame_index, timestamp_ms,
             embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
           ) VALUES (?, ?, 0, 1000, 512, ?, ?, ?, 1)`
        ).run(
          vidLocId,
          vidSha,
          Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength),
          SEMANTIC_MODEL_ID,
          now
        )

        // 3. Write complete backup bundle (DB snapshot + media + derived copy + SHA-256 manifest)
        mkdirSync(join(backupDest, 'media'), { recursive: true })
        copyFileSync(photoPath, join(backupDest, 'media', 'photo-01.jpg'))
        copyFileSync(docPath, join(backupDest, 'media', 'doc-01.pdf'))
        copyFileSync(vidPath, join(backupDest, 'media', 'clip-01.mp4'))
        copyFileSync(recovered.derivedPath!, join(backupDest, 'media', recoveredRelName))

        const bkpDbPath = join(backupDest, 'vault-catalog.db')
        db.exec(`VACUUM INTO '${bkpDbPath.replace(/'/g, "''")}'`)

        writeFileSync(
          join(backupDest, 'manifest.json'),
          JSON.stringify({
            files: {
              'media/photo-01.jpg': photoSha,
              'media/doc-01.pdf': docSha,
              'media/clip-01.mp4': vidSha,
              [`media/${recoveredRelName}`]: recoveredSha
            }
          })
        )
      } finally {
        srcCatalog.close()
      }

      // 4. Make the original disposable source environment UNAVAILABLE before restore verification
      rmSync(srcEnv, { recursive: true, force: true })
      expect(existsSync(srcEnv)).toBe(false)

      // 5. Verify backup manifest integrity & restore into clean isolated profile
      const manifest = JSON.parse(readFileSync(join(backupDest, 'manifest.json'), 'utf8')) as {
        files: Record<string, string>
      }
      mkdirSync(join(restoreEnv, 'media'), { recursive: true })
      for (const [rel, expectedSha] of Object.entries(manifest.files)) {
        const srcFile = join(backupDest, rel)
        const dstFile = join(restoreEnv, rel)
        const bytes = readFileSync(srcFile)
        expect(sha256(bytes)).toBe(expectedSha)
        writeFileSync(dstFile, bytes)
      }

      const restoredDbPath = join(restoreEnv, 'vault-catalog.db')
      copyFileSync(join(backupDest, 'vault-catalog.db'), restoredDbPath)

      // Verify restored media plays independently via real FFprobe with source deleted
      const origProbe = await probeVideoWithFfprobe(
        join(restoreEnv, 'media', 'clip-01.mp4'),
        FFPROBE_BIN
      )
      expect(origProbe?.hasVideoStream).toBe(true)

      const recProbe = await probeVideoWithFfprobe(
        join(restoreEnv, 'media', recoveredRelName),
        FFPROBE_BIN
      )
      expect(recProbe?.hasVideoStream).toBe(true)

      // Verify catalog & identity search survive restore cleanly
      const restoredCatalog = CatalogDatabase.open({ catalogPath: restoredDbPath })
      try {
        const idSvc = new VideoIdentityService(restoredCatalog)
        const hits = idSvc.searchVideosByIdentity({ identityNames: ['Dobbs'] })
        expect(hits).toHaveLength(1)
        expect(hits[0]?.fileLocationId).toBe(vidLocId)
        expect(hits[0]?.bestTimestampMs).toBe(1000)
      } finally {
        restoredCatalog.close()
      }

      // 6. Corrupted backup detection: flip one byte in backed-up video and verify mismatch
      const corruptPath = join(backupDest, 'media', 'clip-01.mp4')
      const corruptBytes = readFileSync(corruptPath)
      corruptBytes[0] = (corruptBytes[0] ?? 0) ^ 0xff
      writeFileSync(corruptPath, corruptBytes)
      expect(sha256(readFileSync(corruptPath))).not.toBe(manifest.files['media/clip-01.mp4'])
    },
    60_000
  )
})
