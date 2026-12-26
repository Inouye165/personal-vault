// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import { VideoIdentityService } from '../../src/main/services/video'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

describe('Backup & Restore of Expanded Features (Migrations 30 & 31 + Video Identities)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('preserves video integrity, recovery records, keyframes, document visual embeddings, and video identities across backup and clean restore', () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'pv-bkp-src-'))
    const restoreDir = mkdtempSync(join(tmpdir(), 'pv-bkp-dst-'))
    tempDirs.push(srcDir, restoreDir)

    const vidBytes = Buffer.from('synthetic-video-payload-immutable')
    const vidPath = join(srcDir, 'clip-01.mp4')
    const vidSha = sha256(vidBytes)
    writeFileSync(vidPath, vidBytes)

    const pdfBytes = Buffer.from('synthetic-pdf-payload-immutable')
    const pdfPath = join(srcDir, 'doc-01.pdf')
    const pdfSha = sha256(pdfBytes)
    writeFileSync(pdfPath, pdfBytes)

    const srcDbPath = join(srcDir, 'vault-catalog.db')
    const backupDbPath = join(restoreDir, 'vault-catalog-backup.db')
    const restoredDbPath = join(restoreDir, 'vault-catalog.db')

    const now = Date.UTC(2024, 9, 12)
    let vidLocId: number
    let pdfLocId: number

    const srcCatalog = CatalogDatabase.open({ catalogPath: srcDbPath })
    try {
      const db = srcCatalog.getRawDb()
      const src = srcCatalog.registerSource(srcDir)

      // Seed video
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

      // Seed Migration 31: video_integrity_reports, video_recovery_records, video_keyframes
      db.prepare(
        `INSERT INTO video_integrity_reports (
           file_location_id, detected_format, extension_mismatch, copy_verified,
           container_readable, video_stream_detected, audio_stream_detected, playback_supported,
           integrity_level, review_category, plain_summary, duration_ms, width_px, height_px,
           codec_label, checked_at_ms
         ) VALUES (?, 'mp4', 0, 1, 1, 1, 1, 1, 'structure_only', 'recovery_available', 'Remux available', 12000, 1280, 720, 'h264', ?)`
      ).run(vidLocId, now)

      db.prepare(
        `INSERT INTO video_recovery_records (
           source_location_id, mode, status,
           derived_path, derived_sha256, derived_byte_size,
           decode_verified, plain_summary, created_at_ms
         ) VALUES (?, 'remux', 'recovered', ?, ?, 2048, 1, 'Repaired copy verified', ?)`
      ).run(vidLocId, join(srcDir, 'derived', 'clip-01-repaired.mp4'), 'c'.repeat(64), now)

      const kfVec = normalizeEmbeddingVector(new Float32Array(512).fill(0.1), 512)
      db.prepare(
        `INSERT INTO video_keyframes (
           file_location_id, content_sha256, frame_index, timestamp_ms,
           embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
         ) VALUES (?, ?, 1, 3000, 512, ?, 'Xenova/clip-vit-base-patch32', ?, 1)`
      ).run(vidLocId, vidSha, Buffer.from(kfVec.buffer, kfVec.byteOffset, kfVec.byteLength), now)

      // Seed PDF + Migration 30 document_visual_embeddings
      const pLoc = db
        .prepare(
          `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, 'doc-01.pdf', '.pdf', 'document', ?, ?)`
        )
        .run(src.id, pdfPath, pdfPath.toLowerCase(), now, now)
      pdfLocId = Number(pLoc.lastInsertRowid)
      const pObs = db
        .prepare(
          `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run(pdfLocId, pdfBytes.length, now, now, now, now)
      const pObsId = Number(pObs.lastInsertRowid)
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run(pdfLocId, pObsId, pdfSha, pdfBytes.length, now, now)

      db.prepare(
        `INSERT INTO document_visual_embeddings (
           file_location_id, discovery_observation_id, content_sha256, content_revision,
           source_kind, page_number, image_ref,
           model_id, model_commit, model_manifest_sha256, preprocessing_version,
           embedding_dimensions, embedding_blob, created_at_ms, is_current
         ) VALUES (?, ?, ?, 'sha', 'pdf_page', 2, 'page:2', 'Xenova/clip-vit-base-patch32', 'pinned', 'manifest', 'v1', 512, ?, ?, 1)`
      ).run(
        pdfLocId,
        pObsId,
        pdfSha,
        Buffer.from(kfVec.buffer, kfVec.byteOffset, kfVec.byteLength),
        now
      )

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
         ) VALUES (?, ?, ?, ?, 'sha', 'video', 3000, 'pet', 'dog', 0.1, 0.1, 0.4, 0.4, 'user_manual', 'id-dobby', 'confirmed', 1, ?, ?)`
      ).run(randomUUID(), vidLocId, vObsId, vidSha, now, now)

      // Consistent backup snapshot via SQLite VACUUM INTO
      db.exec(`VACUUM INTO '${backupDbPath.replace(/'/g, "''")}'`)
    } finally {
      srcCatalog.close()
    }

    // Restore into a separate clean isolated DB file
    writeFileSync(restoredDbPath, readFileSync(backupDbPath))

    const restored = CatalogDatabase.open({ catalogPath: restoredDbPath })
    try {
      const db = restored.getRawDb()

      const ir = db
        .prepare(
          `SELECT review_category, duration_ms FROM video_integrity_reports WHERE file_location_id = ?`
        )
        .get(vidLocId) as { review_category: string; duration_ms: number }
      expect(ir).toEqual({ review_category: 'recovery_available', duration_ms: 12000 })

      const rr = db
        .prepare(
          `SELECT mode, status, decode_verified FROM video_recovery_records WHERE source_location_id = ?`
        )
        .get(vidLocId) as { mode: string; status: string; decode_verified: number }
      expect(rr).toEqual({ mode: 'remux', status: 'recovered', decode_verified: 1 })

      const kf = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM video_keyframes WHERE file_location_id = ? AND is_current = 1`
        )
        .get(vidLocId) as { cnt: number }
      expect(kf.cnt).toBe(1)

      const dv = db
        .prepare(
          `SELECT source_kind, page_number FROM document_visual_embeddings WHERE file_location_id = ? AND is_current = 1`
        )
        .get(pdfLocId) as { source_kind: string; page_number: number }
      expect(dv).toEqual({ source_kind: 'pdf_page', page_number: 2 })

      // Shared video identity search works immediately after clean restore
      const idSvc = new VideoIdentityService(restored)
      const hits = idSvc.searchVideosByIdentity({ identityNames: ['Dobbs'] })
      expect(hits).toHaveLength(1)
      expect(hits[0]?.fileLocationId).toBe(vidLocId)
      expect(hits[0]?.bestTimestampMs).toBe(3000)

      // Original file bytes completely untouched
      expect(sha256(readFileSync(vidPath))).toBe(vidSha)
      expect(sha256(readFileSync(pdfPath))).toBe(pdfSha)
    } finally {
      restored.close()
    }
  })
})
