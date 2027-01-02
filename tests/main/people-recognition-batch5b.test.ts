// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { selectStratifiedReferenceBank } from '../../src/shared/people/matching-core.mjs'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  computeRgbSharpnessScore,
  float32ToBuffer,
  l2NormalizeFloat32
} from '../../src/main/services/people/math'
import { IdentityRepository } from '../../src/main/services/people/identity-repository'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'
import { VideoIdentityService } from '../../src/main/services/video/video-identity-service'

const tempDirs: string[] = []

function makeTempDb(): { catalog: CatalogDatabase; sourceId: number } {
  const dir = mkdtempSync(join(tmpdir(), 'pv-rec-b5b-'))
  tempDirs.push(dir)
  const filePath = join(dir, 'catalog.db')
  const catalog = CatalogDatabase.open({ catalogPath: filePath })
  const src = catalog.registerSource(join(dir, 'source'))
  return { catalog, sourceId: src.id }
}

function makeUnitVec(dim: number, primaryIdx: number): Float32Array {
  const v = new Float32Array(dim)
  v[primaryIdx] = 1
  return l2NormalizeFloat32(v)
}

function seedMediaFile(
  catalog: CatalogDatabase,
  sourceId: number,
  fileName: string,
  sha256: string,
  mediaKind: 'photo' | 'video' = 'photo'
): { fileLocationId: number; discoveryObsId: number } {
  const db = catalog.getRawDb()
  const now = Date.now()
  const origPath = `C:\\test-lib\\${fileName}`
  const flIns = db
    .prepare(
      `INSERT INTO file_locations (
         source_id, original_path, normalized_path, file_name, extension, category, media_kind,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      sourceId,
      origPath,
      origPath.toLowerCase(),
      fileName,
      mediaKind === 'video' ? '.mp4' : '.jpg',
      'photo',
      mediaKind,
      now,
      now
    )
  const fileLocationId = Number(flIns.lastInsertRowid)
  const obsIns = db
    .prepare(
      `INSERT INTO discovery_observations (
         file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
         observed_at_ms, last_seen_at_ms, is_current
       ) VALUES (?, 1024, ?, ?, ?, ?, 1)`
    )
    .run(fileLocationId, now, now, now, now)
  const discoveryObsId = Number(obsIns.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (
       file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms,
       hashed_at_ms, is_active
     ) VALUES (?, ?, ?, 1024, ?, ?, 1)`
  ).run(fileLocationId, discoveryObsId, sha256, now, now)
  return { fileLocationId, discoveryObsId }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Batch 5B People & Pets recognition hardening', () => {
  it('scores crisp textured RGB crops strictly higher than flat or blurred crops', () => {
    const w = 64
    const h = 64
    const flat = new Uint8Array(w * h * 3).fill(128)
    const checkerboard = new Uint8Array(w * h * 3)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const val = ((x >> 1) + (y >> 1)) % 2 === 0 ? 40 : 215
        const idx = (y * w + x) * 3
        checkerboard[idx] = val
        checkerboard[idx + 1] = val
        checkerboard[idx + 2] = val
      }
    }
    expect(computeRgbSharpnessScore(flat, w, h)).toBe(0)
    expect(computeRgbSharpnessScore(checkerboard, w, h)).toBeGreaterThan(0.9)
    expect(computeRgbSharpnessScore(new Uint8Array(12), 2, 2)).toBe(0)
  })

  it('excludes blurred low-quality confirmed references only when a higher-quality reference exists', () => {
    const vGood = makeUnitVec(16, 0)
    const vBlur = makeUnitVec(16, 1)

    const filtered = selectStratifiedReferenceBank(
      [
        {
          identityId: 'good',
          species: 'dog',
          qualityScore: 0.85,
          ageBucket: 'undated',
          vector: vGood
        },
        {
          identityId: 'blur',
          species: 'dog',
          qualityScore: 0.12,
          ageBucket: 'undated',
          vector: vBlur
        }
      ],
      6,
      0.25
    )
    expect(filtered.map((r) => r.identityId)).toEqual(['good'])

    const single = selectStratifiedReferenceBank(
      [
        {
          identityId: 'only_blur',
          species: 'dog',
          qualityScore: 0.1,
          ageBucket: 'undated',
          vector: vBlur
        }
      ],
      6,
      0.25
    )
    expect(single.map((r) => r.identityId)).toEqual(['only_blur'])

    const allLow = selectStratifiedReferenceBank(
      [
        {
          identityId: 'low1',
          species: 'dog',
          qualityScore: 0.18,
          ageBucket: 'undated',
          vector: vBlur
        },
        {
          identityId: 'low2',
          species: 'dog',
          qualityScore: 0.15,
          ageBucket: 'undated',
          vector: vGood
        }
      ],
      6,
      0.25
    )
    expect(allLow.length).toBe(2)
  })

  it('enforces species separation and excludes merged identities in VideoIdentityService', () => {
    const { catalog, sourceId } = makeTempDb()
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const dogVec = makeUnitVec(384, 0)

      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
         VALUES ('id-dog', 'pet', 'dog', 'Bo', 'bo', 1, 1, 0, 0, ?, ?)`
      ).run(now, now)
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, merged_into_identity_id, created_at_ms, updated_at_ms)
         VALUES ('id-merged', 'pet', 'cat', 'OldCat', 'oldcat', 1, 1, 0, 0, 'id-dog', ?, ?)`
      ).run(now, now)

      const refPhoto = seedMediaFile(catalog, sourceId, 'bo-ref.jpg', 'a'.repeat(64), 'photo')
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, detector_model_id, detector_version, detection_confidence, quality_score,
           identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-ref-dog', ?, ?, ?, ?, 'photo', 'pet', 'dog', 0.1, 0.1, 0.5, 0.5, 'user_manual', 'manual', 'v1', 1.0, 0.9, 'id-dog', 'confirmed', 1, ?, ?)`
      ).run(
        refPhoto.fileLocationId,
        refPhoto.discoveryObsId,
        'a'.repeat(64),
        `sha256:${'a'.repeat(64)}`,
        now,
        now
      )
      db.prepare(
        `INSERT INTO identity_embeddings (observation_id, content_sha256, model_id, model_commit, model_manifest_sha256, preprocessing_version, dimensions, vector_blob, created_at_ms)
         VALUES ('obs-ref-dog', ?, 'dinov2-small', 'pinned', 'local', 'dinov2-v1', 384, ?, ?)`
      ).run('a'.repeat(64), float32ToBuffer(dogVec), now)

      const video = seedMediaFile(catalog, sourceId, 'mixed.mp4', 'b'.repeat(64), 'video')
      const svc = new VideoIdentityService(catalog)
      const summary = svc.recordFrameIdentities(
        video.fileLocationId,
        video.discoveryObsId,
        'b'.repeat(64),
        [
          {
            timestampMs: 1000,
            subjectKind: 'pet',
            species: 'cat',
            bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.9,
            qualityScore: 0.85,
            embedding: dogVec,
            embedderModelId: 'dinov2-small',
            preprocessingVersion: 'dinov2-v1'
          },
          {
            timestampMs: 1000,
            subjectKind: 'pet',
            species: 'dog',
            bbox: { x: 0.5, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.9,
            qualityScore: 0.9,
            embedding: dogVec,
            embedderModelId: 'dinov2-small',
            preprocessingVersion: 'dinov2-v1'
          }
        ]
      )
      expect(summary.observationsInserted).toBe(2)
      expect(summary.autoMatched).toBe(1)

      const rows = db
        .prepare(
          `SELECT species, identity_id, assignment_state FROM identity_observations WHERE file_location_id = ?`
        )
        .all(video.fileLocationId) as Array<{
        species: string
        identity_id: string | null
        assignment_state: string
      }>
      expect(rows.find((r) => r.species === 'cat')?.assignment_state).toBe('unknown')
      expect(rows.find((r) => r.species === 'dog')?.identity_id).toBe('id-dog')
      expect(rows.find((r) => r.species === 'dog')?.assignment_state).toBe('auto_matched')
    } finally {
      catalog.close()
    }
  })

  it('prevents two dogs in the same video frame from both auto-matching the same identity', () => {
    const { catalog, sourceId } = makeTempDb()
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const dogVec = makeUnitVec(384, 0)
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
         VALUES ('id-bo', 'pet', 'dog', 'Bo', 'bo', 1, 1, 0, 0, ?, ?)`
      ).run(now, now)
      const refPhoto = seedMediaFile(catalog, sourceId, 'bo-ref2.jpg', 'c'.repeat(64), 'photo')
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, detector_model_id, detector_version, detection_confidence, quality_score,
           identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-ref-bo', ?, ?, ?, ?, 'photo', 'pet', 'dog', 0.1, 0.1, 0.5, 0.5, 'user_manual', 'manual', 'v1', 1.0, 0.9, 'id-bo', 'confirmed', 1, ?, ?)`
      ).run(
        refPhoto.fileLocationId,
        refPhoto.discoveryObsId,
        'c'.repeat(64),
        `sha256:${'c'.repeat(64)}`,
        now,
        now
      )
      db.prepare(
        `INSERT INTO identity_embeddings (observation_id, content_sha256, model_id, model_commit, model_manifest_sha256, preprocessing_version, dimensions, vector_blob, created_at_ms)
         VALUES ('obs-ref-bo', ?, 'dinov2-small', 'pinned', 'local', 'dinov2-v1', 384, ?, ?)`
      ).run('c'.repeat(64), float32ToBuffer(dogVec), now)

      const video = seedMediaFile(catalog, sourceId, 'two-dogs.mp4', 'd'.repeat(64), 'video')
      const svc = new VideoIdentityService(catalog)
      const summary = svc.recordFrameIdentities(
        video.fileLocationId,
        video.discoveryObsId,
        'd'.repeat(64),
        [
          {
            timestampMs: 2000,
            subjectKind: 'pet',
            species: 'dog',
            bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.92,
            qualityScore: 0.88,
            embedding: dogVec,
            embedderModelId: 'dinov2-small',
            preprocessingVersion: 'dinov2-v1'
          },
          {
            timestampMs: 2050,
            subjectKind: 'pet',
            species: 'dog',
            bbox: { x: 0.55, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.91,
            qualityScore: 0.87,
            embedding: dogVec,
            embedderModelId: 'dinov2-small',
            preprocessingVersion: 'dinov2-v1'
          }
        ]
      )
      expect(summary.autoMatched).toBe(0)
      expect(summary.needsReview).toBe(2)

      // Sliding-window boundary check: 2120ms & 2130ms straddle the 2125ms fixed grid boundary
      // and must STILL be caught as same-scene sibling conflicts.
      const video2 = seedMediaFile(
        catalog,
        sourceId,
        'two-dogs-boundary.mp4',
        '9'.repeat(64),
        'video'
      )
      const summary2 = svc.recordFrameIdentities(
        video2.fileLocationId,
        video2.discoveryObsId,
        '9'.repeat(64),
        [
          {
            timestampMs: 2120,
            subjectKind: 'pet',
            species: 'dog',
            bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.92,
            qualityScore: 0.88,
            embedding: dogVec,
            embedderModelId: 'dinov2-small',
            preprocessingVersion: 'dinov2-v1'
          },
          {
            timestampMs: 2130,
            subjectKind: 'pet',
            species: 'dog',
            bbox: { x: 0.55, y: 0.1, w: 0.3, h: 0.3 },
            detectionConfidence: 0.91,
            qualityScore: 0.87,
            embedding: dogVec,
            embedderModelId: 'dinov2-small',
            preprocessingVersion: 'dinov2-v1'
          }
        ]
      )
      expect(summary2.autoMatched).toBe(0)
      expect(summary2.needsReview).toBe(2)
    } finally {
      catalog.close()
    }
  })

  it('never promotes auto_matched or needs_review observations into trusted reference vectors', () => {
    const { catalog, sourceId } = makeTempDb()
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const v = makeUnitVec(128, 3)
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
         VALUES ('id-elena', 'person', 'human', 'Elena', 'elena', 1, 1, 0, 0, ?, ?)`
      ).run(now, now)
      const media = seedMediaFile(catalog, sourceId, 'unconfirmed.jpg', 'e'.repeat(64), 'photo')
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, detector_model_id, detector_version, detection_confidence, quality_score,
           identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-auto-only', ?, ?, ?, ?, 'photo', 'human_face', 'human', 0.1, 0.1, 0.5, 0.5, 'auto_detector', 'yunet', 'v1', 0.95, 0.9, 'id-elena', 'auto_matched', 1, ?, ?)`
      ).run(
        media.fileLocationId,
        media.discoveryObsId,
        'e'.repeat(64),
        `sha256:${'e'.repeat(64)}`,
        now,
        now
      )
      db.prepare(
        `INSERT INTO identity_embeddings (observation_id, content_sha256, model_id, model_commit, model_manifest_sha256, preprocessing_version, dimensions, vector_blob, created_at_ms)
         VALUES ('obs-auto-only', ?, 'sface-2021dec', 'pinned', 'local', 'sface-v1', 128, ?, ?)`
      ).run('e'.repeat(64), float32ToBuffer(v), now)

      const video = seedMediaFile(catalog, sourceId, 'probe.mp4', 'f'.repeat(64), 'video')
      const svc = new VideoIdentityService(catalog)
      const summary = svc.recordFrameIdentities(
        video.fileLocationId,
        video.discoveryObsId,
        'f'.repeat(64),
        [
          {
            timestampMs: 500,
            subjectKind: 'human_face',
            species: 'human',
            bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
            detectionConfidence: 0.95,
            qualityScore: 0.9,
            embedding: v,
            embedderModelId: 'sface-2021dec',
            preprocessingVersion: 'sface-v1'
          }
        ]
      )
      expect(summary.autoMatched).toBe(0)
      expect(summary.unknown).toBe(1)
    } finally {
      catalog.close()
    }
  })

  it('learns from confirmed corrections, honors rejections, and avoids duplicate identities on photo matching', () => {
    const { catalog, sourceId } = makeTempDb()
    try {
      const db = catalog.getRawDb()
      const repo = new IdentityRepository(db)
      const now = Date.now()
      const vBo = makeUnitVec(384, 0)
      const vOther = makeUnitVec(384, 1)

      const bo = repo.createIdentity({
        kind: 'pet',
        species: 'dog',
        displayName: 'Bo',
        isNamed: true
      })
      const sunny = repo.createIdentity({
        kind: 'pet',
        species: 'dog',
        displayName: 'Sunny',
        isNamed: true
      })

      const refMedia = seedMediaFile(catalog, sourceId, 'bo-conf.jpg', '1'.repeat(64), 'photo')
      const probeMedia = seedMediaFile(catalog, sourceId, 'bo-probe.jpg', '2'.repeat(64), 'photo')
      const rejMedia = seedMediaFile(catalog, sourceId, 'rej-probe.jpg', '3'.repeat(64), 'photo')

      const savePet = (
        media: { fileLocationId: number; discoveryObsId: number },
        sha: string,
        vec: Float32Array
      ): string => {
        const ids = repo.saveAutoObservationsForPhoto({
          fileLocationId: media.fileLocationId,
          discoveryObservationId: media.discoveryObsId,
          contentSha256: sha,
          contentRevision: `sha256:${sha}`,
          humanModelVersion: null,
          petModelVersion: 'dinov2-v1',
          status: 'analyzed',
          observations: [
            {
              fileLocationId: media.fileLocationId,
              discoveryObservationId: media.discoveryObsId,
              contentSha256: sha,
              contentRevision: `sha256:${sha}`,
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
              landmarks: null,
              detectorModelId: 'rtdetr',
              detectorVersion: 'v1',
              detectionConfidence: 0.94,
              qualityScore: 0.9,
              embedding: {
                modelId: 'dinov2-small',
                modelCommit: 'pinned',
                modelManifestSha256: 'local',
                preprocessingVersion: 'dinov2-v1',
                vector: vec
              }
            }
          ]
        })
        return ids[0]!
      }

      const refObsId = savePet(refMedia, '1'.repeat(64), vBo)
      repo.assignObservation({ observationId: refObsId, identityId: bo.id, action: 'confirm' })

      const probeObsId = savePet(probeMedia, '2'.repeat(64), vBo)

      const rejObsId = savePet(rejMedia, '3'.repeat(64), vBo)
      repo.assignObservation({ observationId: rejObsId, identityId: bo.id, action: 'reject' })

      const sunnyMedia = seedMediaFile(catalog, sourceId, 'sunny-conf.jpg', '4'.repeat(64), 'photo')
      const sunnyObsId = savePet(sunnyMedia, '4'.repeat(64), vOther)
      repo.assignObservation({ observationId: sunnyObsId, identityId: sunny.id, action: 'confirm' })
      void now

      recalculateMatchesAndClusters(repo, { subjectKind: 'pet' })

      const probeRow = db
        .prepare('SELECT identity_id, assignment_state FROM identity_observations WHERE id = ?')
        .get(probeObsId) as { identity_id: string | null; assignment_state: string }
      expect(probeRow.identity_id).toBe(bo.id)
      expect(probeRow.assignment_state).toBe('auto_matched')

      const rejRow = db
        .prepare(
          'SELECT identity_id, suggested_identity_id FROM identity_observations WHERE id = ?'
        )
        .get(rejObsId) as { identity_id: string | null; suggested_identity_id: string | null }
      expect(rejRow.identity_id).not.toBe(bo.id)
      expect(rejRow.suggested_identity_id).not.toBe(bo.id)

      // Named identities remain unique (no duplicate Bo created)
      const boCount = db
        .prepare(`SELECT COUNT(*) AS c FROM identities WHERE normalized_name = 'bo'`)
        .get() as { c: number }
      expect(boCount.c).toBe(1)
    } finally {
      catalog.close()
    }
  })
})
