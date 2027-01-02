// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  HUMAN_RECOGNITION_VERSION,
  PET_RECOGNITION_VERSION
} from '../../src/main/services/people/manifest'
import { float32ToBuffer, l2NormalizeFloat32 } from '../../src/main/services/people/math'
import { SEMANTIC_MODEL_ID } from '../../src/main/services/semantic/manifest'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import {
  VideoFrameIdentityDetector,
  VideoIdentityService,
  VideoVisualIndexService
} from '../../src/main/services/video'
import { resolveVerifiedPeopleModelsDir } from '../helpers/verified-model-paths'

const MODELS_ROOT = resolveVerifiedPeopleModelsDir()
const FIXTURES_ROOT = join(process.cwd(), 'temp', 'real-identity-fixtures')
const VISUAL_ROOT = join(process.cwd(), 'temp', 'real-visual-fixtures')
const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')

const YUNET = join(MODELS_ROOT, 'yunet', 'face_detection_yunet_2023mar.onnx')
const SFACE = join(MODELS_ROOT, 'sface', 'face_recognition_sface_2021dec.onnx')
const RTDETR = join(MODELS_ROOT, 'rtdetr_r50vd', 'model_quantized.onnx')
const DINOV2 = join(MODELS_ROOT, 'dinov2_small', 'model.onnx')

const PERSON_A_ENROLL = join(FIXTURES_ROOT, 'person_a_2.jpg')
const PERSON_A_VIDEO_SRC = join(FIXTURES_ROOT, 'person_a_3.jpg')
const PERSON_B_SRC = join(FIXTURES_ROOT, 'person_b_1.jpg')
const DOG_A_SRC = join(FIXTURES_ROOT, 'dog_a.jpg')
const CAT_SRC = join(VISUAL_ROOT, 'sample-d.jpg')

const CAN_RUN =
  existsSync(FFMPEG_BIN) &&
  existsSync(YUNET) &&
  existsSync(SFACE) &&
  existsSync(RTDETR) &&
  existsSync(DINOV2) &&
  existsSync(PERSON_A_ENROLL) &&
  existsSync(PERSON_A_VIDEO_SRC) &&
  existsSync(PERSON_B_SRC) &&
  existsSync(DOG_A_SRC) &&
  existsSync(CAT_SRC)

function makeStillVideo(imgPath: string, outMp4: string, durationSec = 2): void {
  const gen = spawnSync(
    FFMPEG_BIN,
    [
      '-y',
      '-loglevel',
      'error',
      '-loop',
      '1',
      '-i',
      imgPath,
      '-t',
      String(durationSec),
      '-vf',
      'scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-r',
      '5',
      outMp4
    ],
    { shell: false }
  )
  expect(gen.status).toBe(0)
}

function seedVideoRow(
  catalog: CatalogDatabase,
  dir: string,
  filePath: string,
  name: string,
  nowMs: number,
  mediaKind: 'photo' | 'video' = 'video'
): { locId: number; obsId: number; sha: string } {
  const db = catalog.getRawDb()
  const bytes = readFileSync(filePath)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const src = catalog.registerSource(dir)
  const ext = mediaKind === 'photo' ? '.jpg' : '.mp4'
  const loc = db
    .prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, 'photo', ?, ?, ?)`
    )
    .run(src.id, filePath, filePath.toLowerCase(), name, ext, mediaKind, nowMs, nowMs)
  const locId = Number(loc.lastInsertRowid)
  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(locId, bytes.length, nowMs, nowMs, nowMs, nowMs)
  const obsId = Number(obs.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run(locId, obsId, sha, bytes.length, nowMs, nowMs)
  return { locId, obsId, sha }
}

describe('Milestone 4: Real-Model Video Identity Acceptance (YuNet + SFace + RT-DETR + DINOv2)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it.skipIf(!CAN_RUN)(
    'enrolls real reference photo, runs unmocked ONNX detection/embedding on extracted FFmpeg video frames, matches identity accurately, rejects negative controls, and persists status in Migration 32',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'pv-real-vid-id-'))
      tempDirs.push(workDir)

      // Neutral filenames so zero filename leakage is possible
      const vidA = join(workDir, 'clip_01.mp4') // Distinct photo of Person A
      const vidB = join(workDir, 'clip_02.mp4') // Different person (Person B negative control)
      const vidDog = join(workDir, 'clip_03.mp4') // Real dog (Golden Retriever)
      const vidCat = join(workDir, 'clip_04.mp4') // Real cat (negative control for dog)
      makeStillVideo(PERSON_A_VIDEO_SRC, vidA, 2)
      makeStillVideo(PERSON_B_SRC, vidB, 2)
      makeStillVideo(DOG_A_SRC, vidDog, 2)
      makeStillVideo(CAT_SRC, vidCat, 2)

      const detector = new VideoFrameIdentityDetector({
        modelManager: {
          getStatus: () => ({
            state: 'ready',
            humanReady: true,
            petReady: true,
            totalBytes: 0,
            downloadedBytes: 0,
            installDir: MODELS_ROOT,
            executionProvider: 'cpu',
            activeProviderDescription: 'CPU (local test)',
            error: null,
            details: {
              humanModelLabel: 'YuNet + SFace',
              petModelLabel: 'RT-DETR + DINOv2',
              experimentalPetNote: 'Local acceptance eval'
            }
          }),
          getResolvedArtifactPaths: () => ({
            yunetPath: YUNET,
            sfacePath: SFACE,
            rtdetrPath: RTDETR,
            dinov2Path: DINOV2
          }),
          getExecutionProviderPreference: () => 'cpu',
          hasOptedIn: () => true,
          markOptedIn: () => {},
          onStatus: () => () => {}
        }
      })

      const dbPath = join(workDir, 'vault-catalog.db')
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const db = catalog.getRawDb()
        const now = Date.UTC(2024, 7, 15)

        // 1. Real enrollment of Person A from distinct reference photograph via YuNet + SFace
        const enrollBytes = readFileSync(PERSON_A_ENROLL)
        const enrollRes = await detector.detectDetailed(enrollBytes, 0, {
          runHuman: true,
          runPet: false
        })
        expect(enrollRes.humanOutcome).toBe('ok')
        const faceEnroll = enrollRes.detections.find((d) => d.subjectKind === 'human_face')
        expect(faceEnroll).toBeDefined()
        expect(faceEnroll!.embedding).toBeTruthy()

        // 2. Real enrollment of Dog A from reference image via RT-DETR + DINOv2
        const dogEnrollRes = await detector.detectDetailed(readFileSync(DOG_A_SRC), 0, {
          runHuman: false,
          runPet: true
        })
        expect(dogEnrollRes.petOutcome).toBe('ok')
        const dogEnroll = dogEnrollRes.detections.find(
          (d) => d.subjectKind === 'pet' && d.species === 'dog'
        )
        expect(dogEnroll).toBeDefined()
        expect(dogEnroll!.embedding).toBeTruthy()

        // Save confirmed identities into shared People & Pets tables
        const seedRef = (
          id: string,
          kind: 'person' | 'pet',
          species: string,
          displayName: string,
          refPath: string,
          det: NonNullable<typeof faceEnroll>
        ) => {
          db.prepare(
            `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, 1, 1, 0, 0, ?, ?)`
          ).run(id, kind, species, displayName, displayName.toLowerCase(), now, now)
          const refRow = seedVideoRow(catalog, workDir, refPath, `ref_${id}.jpg`, now, 'photo')
          const obsId = randomUUID()
          db.prepare(
            `INSERT INTO identity_observations (
               id, file_location_id, discovery_observation_id, content_sha256, content_revision,
               media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
               detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, 'ref', 'photo', ?, ?, ?, ?, ?, ?, 'user_manual', ?, 'confirmed', 1, ?, ?)`
          ).run(
            obsId,
            refRow.locId,
            refRow.obsId,
            refRow.sha,
            det.subjectKind,
            det.species,
            det.bbox.x,
            det.bbox.y,
            det.bbox.w,
            det.bbox.h,
            id,
            now,
            now
          )
          const norm = l2NormalizeFloat32(det.embedding!)
          db.prepare(
            `INSERT INTO identity_embeddings (
               observation_id, content_sha256, model_id, model_commit, model_manifest_sha256,
               preprocessing_version, dimensions, vector_blob, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            obsId,
            refRow.sha,
            det.embedderModelId ?? 'local',
            det.modelCommit ?? 'pinned',
            det.modelManifestSha256 ?? 'local',
            det.preprocessingVersion ?? 'v1',
            norm.length,
            float32ToBuffer(norm),
            now
          )
        }

        seedRef('id-person-a', 'person', 'human', 'PersonAlpha', PERSON_A_ENROLL, faceEnroll!)
        seedRef('id-dog-a', 'pet', 'dog', 'DogAlpha', DOG_A_SRC, dogEnroll!)

        // 3. Seed neutral videos (zero identifying filenames)
        const vA = seedVideoRow(catalog, workDir, vidA, 'clip_01.mp4', now)
        const vB = seedVideoRow(catalog, workDir, vidB, 'clip_02.mp4', now)
        const vDog = seedVideoRow(catalog, workDir, vidDog, 'clip_03.mp4', now)
        const vCat = seedVideoRow(catalog, workDir, vidCat, 'clip_04.mp4', now)

        const dummyVec = normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512)
        const service = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          embedImage: async () => dummyVec,
          getIdentityModalityAvailability: () => detector.getModalityAvailability(),
          detectFrameIdentitiesDetailed: (bytes, ts, opts) =>
            detector.detectDetailed(bytes, ts, opts)
        })

        // Run real FFmpeg extraction + real YuNet/SFace/RT-DETR/DINOv2 inference
        const res = await service.indexPendingVideos({ limit: 10, maxFramesPerVideo: 2 })
        expect(res.indexedVideos).toBe(4)

        const procRows = db
          .prepare(
            `SELECT file_location_id, modality, model_version, status, subjects_found FROM video_identity_processing ORDER BY file_location_id, modality`
          )
          .all() as Array<{
          file_location_id: number
          modality: string
          model_version: string
          status: string
          subjects_found: number
        }>
        console.log('[real-video-identity] processing rows:', JSON.stringify(procRows))

        // Every modality completed honestly with pinned versions
        for (const r of procRows) {
          expect(['completed_with_subjects', 'completed_no_subjects']).toContain(r.status)
          expect(r.model_version).toBe(
            r.modality === 'human' ? HUMAN_RECOGNITION_VERSION : PET_RECOGNITION_VERSION
          )
        }

        const idSvc = new VideoIdentityService(catalog)
        const personAHits = idSvc.searchVideosByIdentity({ identityNames: ['PersonAlpha'] })
        const dogAHits = idSvc.searchVideosByIdentity({ identityNames: ['DogAlpha'] })
        const catSpeciesHits = idSvc.searchVideosByIdentity({ species: 'cat' })

        console.log(
          '[real-video-identity] PersonAlpha hits:',
          JSON.stringify(
            personAHits.map((h) => ({
              id: h.fileLocationId,
              file: h.originalFilename,
              score: Number(h.score.toFixed(4)),
              state: h.assignmentState
            }))
          )
        )
        console.log(
          '[real-video-identity] DogAlpha hits:',
          JSON.stringify(
            dogAHits.map((h) => ({
              id: h.fileLocationId,
              file: h.originalFilename,
              score: Number(h.score.toFixed(4)),
              state: h.assignmentState
            }))
          )
        )
        console.log(
          '[real-video-identity] Cat species hits:',
          JSON.stringify(
            catSpeciesHits.map((h) => ({ id: h.fileLocationId, file: h.originalFilename }))
          )
        )

        // Person A (distinct photo inside clip_01.mp4) MUST match; Person B (clip_02.mp4) MUST NOT match
        expect(personAHits.map((h) => h.fileLocationId)).toContain(vA.locId)
        expect(personAHits.map((h) => h.fileLocationId)).not.toContain(vB.locId)

        // Dog A (clip_03.mp4) MUST match; Cat (clip_04.mp4) MUST NOT match DogAlpha
        expect(dogAHits.map((h) => h.fileLocationId)).toContain(vDog.locId)
        expect(dogAHits.map((h) => h.fileLocationId)).not.toContain(vCat.locId)

        // Also assert CLIP keyframe model version exists cleanly
        const kfCnt = (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM video_keyframes WHERE model_id = ?`)
            .get(SEMANTIC_MODEL_ID) as { cnt: number }
        ).cnt
        expect(kfCnt).toBeGreaterThanOrEqual(4)
      } finally {
        await detector.dispose()
        catalog.close()
      }
    },
    180_000
  )
})
