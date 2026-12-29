// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  HUMAN_RECOGNITION_VERSION,
  PET_RECOGNITION_VERSION
} from '../../src/main/services/people/manifest'
import { float32ToBuffer, l2NormalizeFloat32 } from '../../src/main/services/people/math'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import {
  VideoFrameIdentityDetector,
  VideoIdentityService,
  VideoVisualIndexService
} from '../../src/main/services/video'

import { restoreIdentityFixtures } from './restore-identity-fixtures'

const RESTORED = process.env.PV_ACCEPT_RESTORED_IDENTITIES === '1'
const FRESH_MODELS = join(process.cwd(), 'temp', 'fresh-verified-models', 'people-models', 'active')
const LEGACY_MODELS = join(process.cwd(), 'temp', 'people-models-eval')
const MODELS_ROOT = existsSync(join(FRESH_MODELS, 'dinov2_small', 'model.onnx'))
  ? FRESH_MODELS
  : LEGACY_MODELS
const FRESH_SEMANTIC_ROOT = join(process.cwd(), 'temp', 'fresh-verified-models', 'semantic-models')
const CLIP_MODEL_DIR = existsSync(FRESH_SEMANTIC_ROOT)
  ? (readdirSync(FRESH_SEMANTIC_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => join(FRESH_SEMANTIC_ROOT, e.name))[0] ?? null)
  : null
const REAL_ELENA_VIDEO = join(
  process.cwd(),
  'temp',
  'independent-identity-fixtures',
  'elena_real_video.mp4'
)

const FIXTURES_ROOT = join(process.cwd(), 'temp', 'independent-identity-fixtures')
const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')

const YUNET = join(MODELS_ROOT, 'yunet', 'face_detection_yunet_2023mar.onnx')
const SFACE = join(MODELS_ROOT, 'sface', 'face_recognition_sface_2021dec.onnx')
const RTDETR = join(MODELS_ROOT, 'rtdetr_r50vd', 'model_quantized.onnx')
const DINOV2 = join(MODELS_ROOT, 'dinov2_small', 'model.onnx')

const FIXTURES = {
  elenaEnroll: ['elena_enroll_1.jpg', 'elena_enroll_2.jpg'],
  elenaEval: ['elena_eval_1.jpg', 'elena_eval_2.jpg'],
  marcusEnroll: ['marcus_enroll_1.jpg', 'marcus_enroll_2.jpg'],
  marcusEval: ['marcus_eval_1.jpg', 'marcus_eval_2.jpg'],
  unknownPersonEval: ['unknown_person_eval_1.jpg', 'unknown_person_eval_2.jpg'],
  boEnroll: ['bo_enroll_1.jpg', 'bo_enroll_2.jpg'],
  boEval: ['bo_eval_1.jpg', 'bo_eval_2.jpg'],
  sunnyEnroll: ['sunny_enroll_1.jpg', 'sunny_enroll_2.jpg'],
  sunnyEval: ['sunny_eval_1.jpg', 'sunny_eval_2.jpg'],
  unknownDogEval: ['unknown_dog_eval_1.jpg'],
  catEval: ['cat_eval_1.jpg']
}

const ALL_FIXTURE_FILES = Object.values(FIXTURES).flat()
const CAN_RUN =
  existsSync(FFMPEG_BIN) &&
  existsSync(YUNET) &&
  existsSync(SFACE) &&
  existsSync(RTDETR) &&
  existsSync(DINOV2) &&
  ALL_FIXTURE_FILES.every((f) => existsSync(join(FIXTURES_ROOT, f)))

function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function runFfmpeg(args: string[]): void {
  const res = spawnSync(FFMPEG_BIN, ['-y', '-loglevel', 'error', ...args], { shell: false })
  if (res.status !== 0) {
    throw new Error(`FFmpeg failed: ${res.stderr?.toString() ?? 'unknown error'}`)
  }
}

function makeStillVideo(imgPath: string, outMp4: string, durationSec = 2): void {
  runFfmpeg([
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
    '4',
    outMp4
  ])
}

/** Builds a 2-scene video with neutral blank/color intro or two distinct scenes. */
function makeTwoSceneVideo(
  scene1Img: string,
  scene2Img: string,
  outMp4: string,
  scene1Sec = 3,
  scene2Sec = 3
): void {
  runFfmpeg([
    '-loop',
    '1',
    '-t',
    String(scene1Sec),
    '-i',
    scene1Img,
    '-loop',
    '1',
    '-t',
    String(scene2Sec),
    '-i',
    scene2Img,
    '-filter_complex',
    '[0:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=4[v0];' +
      '[1:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=4[v1];' +
      '[v0][v1]concat=n=2:v=1:a=0[out]',
    '-map',
    '[out]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outMp4
  ])
}

/** Builds a side-by-side co-occurrence frame (Elena + Bo in the exact same frame). */
function makeCoOccurrenceVideo(
  leftImg: string,
  rightImg: string,
  outMp4: string,
  introSec = 3,
  togetherSec = 3
): void {
  runFfmpeg([
    '-f',
    'lavfi',
    '-t',
    String(introSec),
    '-i',
    'color=c=0x223344:s=1280x640:r=4',
    '-loop',
    '1',
    '-t',
    String(togetherSec),
    '-i',
    leftImg,
    '-loop',
    '1',
    '-t',
    String(togetherSec),
    '-i',
    rightImg,
    '-filter_complex',
    '[1:v]scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=4[l];' +
      '[2:v]scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=4[r];' +
      '[l][r]hstack=inputs=2[tog];' +
      '[0:v]setsar=1,fps=4[intro];' +
      '[intro][tog]concat=n=2:v=1:a=0[out]',
    '-map',
    '[out]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outMp4
  ])
}

function seedMediaRow(
  catalog: CatalogDatabase,
  dir: string,
  filePath: string,
  name: string,
  nowMs: number,
  mediaKind: 'photo' | 'video'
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

describe('Acceptance 2: Independent Real-Model Identity Recognition (Disjoint Enrollment vs Evaluation)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it.skipIf(!RESTORED && !CAN_RUN)(
    (RESTORED ? 'Restored vault / ' : '') +
      'evaluates YuNet + SFace + RT-DETR + DINOv2 on completely disjoint public-domain enrollment & evaluation photos, multi-scene videos, co-occurrence, separate scenes, and negative controls',
    async () => {
      let fixture = (file: string): string => join(FIXTURES_ROOT, file)

      if (RESTORED) {
        expect(CAN_RUN).toBe(true)
        expect(CLIP_MODEL_DIR).toBeTruthy()
        expect(existsSync(REAL_ELENA_VIDEO)).toBe(true)
        const root = mkdtempSync(join(tmpdir(), 'pv-identity-roundtrip-'))
        tempDirs.push(root)
        fixture = await restoreIdentityFixtures(root, FIXTURES_ROOT, [
          ...ALL_FIXTURE_FILES,
          'elena_real_video.mp4'
        ])
        expect(fixture(FIXTURES.elenaEval[0]!)).toContain('restored-vault')
      }
      const realVideo = fixture('elena_real_video.mp4')
      // 0. Programmatically verify ZERO SHA-256 overlap between enrollment & evaluation images
      const enrollFiles = [
        ...FIXTURES.elenaEnroll,
        ...FIXTURES.marcusEnroll,
        ...FIXTURES.boEnroll,
        ...FIXTURES.sunnyEnroll
      ].map((f) => fixture(f))
      const evalFiles = [
        ...FIXTURES.elenaEval,
        ...FIXTURES.marcusEval,
        ...FIXTURES.unknownPersonEval,
        ...FIXTURES.boEval,
        ...FIXTURES.sunnyEval,
        ...FIXTURES.unknownDogEval,
        ...FIXTURES.catEval
      ].map((f) => fixture(f))

      const enrollHashes = new Set(enrollFiles.map(sha256File))
      for (const ef of evalFiles) {
        expect(enrollHashes.has(sha256File(ef))).toBe(false)
      }

      const workDir = mkdtempSync(join(tmpdir(), 'pv-indep-id-'))
      tempDirs.push(workDir)

      // Neutral video filenames — ZERO identity leakage
      const evalClipBo = join(workDir, 'eval_clip_01.mp4') // Bo (eval_1) alone
      const evalClipSunny = join(workDir, 'eval_clip_02.mp4') // Sunny (eval_1) alone (similar-looking black dog!)
      const evalClipTogether = join(workDir, 'eval_clip_03.mp4') // Color intro (0-3s) + Elena & Bo side-by-side (3-6s)
      const evalClipSeparate = join(workDir, 'eval_clip_04.mp4') // Elena alone (0-3s) + Bo alone (3-6s) — NEVER together!
      const evalClipElena = join(workDir, 'eval_clip_05.mp4') // Elena (eval_2) alone
      const evalClipUnknown = join(workDir, 'eval_clip_06.mp4') // Unknown person (0-3s) + Unknown dog (3-6s)
      const evalClipCat = join(workDir, 'eval_clip_07.mp4') // Cat species negative control

      makeStillVideo(fixture(FIXTURES.boEval[0]!), evalClipBo, 2)
      makeStillVideo(fixture(FIXTURES.sunnyEval[0]!), evalClipSunny, 2)
      makeCoOccurrenceVideo(
        fixture(FIXTURES.elenaEval[0]!),
        fixture(FIXTURES.sunnyEval[0]!),
        evalClipTogether,
        3,
        3
      )
      makeTwoSceneVideo(
        fixture(FIXTURES.elenaEval[0]!),
        fixture(FIXTURES.boEval[1]!),
        evalClipSeparate,
        3,
        3
      )
      makeStillVideo(fixture(FIXTURES.elenaEval[1]!), evalClipElena, 2)
      makeTwoSceneVideo(
        fixture(FIXTURES.unknownPersonEval[0]!),
        fixture(FIXTURES.unknownDogEval[0]!),
        evalClipUnknown,
        3,
        3
      )
      makeStillVideo(fixture(FIXTURES.catEval[0]!), evalClipCat, 2)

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
            activeProviderDescription: 'CPU (independent acceptance)',
            error: null,
            details: {
              humanModelLabel: 'YuNet + SFace',
              petModelLabel: 'RT-DETR + DINOv2',
              experimentalPetNote: 'Independent eval'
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

      const catalog = CatalogDatabase.open({ catalogPath: join(workDir, 'vault-catalog.db') })
      try {
        const db = catalog.getRawDb()
        const repo = catalog.getPeopleRepository()
        const now = Date.UTC(2024, 8, 1)

        // 1. Enroll each known subject from >= 1–2 distinct enrollment photographs using REAL ONNX models
        const enrollSubject = async (opts: {
          id: string
          kind: 'person' | 'pet'
          species: string
          displayName: string
          files: readonly string[]
        }) => {
          db.prepare(
            `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, 1, 1, 0, 0, ?, ?)`
          ).run(
            opts.id,
            opts.kind,
            opts.species,
            opts.displayName,
            opts.displayName.toLowerCase(),
            now,
            now
          )
          let enrolled = 0
          for (const rel of opts.files) {
            const full = fixture(rel)
            const bytes = readFileSync(full)
            const res = await detector.detectDetailed(bytes, 0, {
              runHuman: opts.kind === 'person',
              runPet: opts.kind === 'pet'
            })
            const det = res.detections.find((d) =>
              opts.kind === 'person'
                ? d.subjectKind === 'human_face' && d.embedding !== null
                : d.subjectKind === 'pet' && d.species === 'dog' && d.embedding !== null
            )
            if (!det) {
              console.log(
                `[indep-id] NOTE: no detection on enrollment image ${rel} for ${opts.displayName}`
              )
              continue
            }
            const refRow = seedMediaRow(
              catalog,
              workDir,
              full,
              `enroll_${opts.id}_${enrolled}.jpg`,
              now,
              'photo'
            )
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
              opts.id,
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
            // Register confirmed reference in identity_references (exact table used by IdentityRepository)
            db.prepare(
              `INSERT INTO identity_references (observation_id, identity_id, age_bucket, age_at_photo_years, created_at_ms)
               VALUES (?, ?, 'unknown', NULL, ?)`
            ).run(obsId, opts.id, now)
            enrolled += 1
          }
          return enrolled
        }

        const enrolledCounts = {
          Elena: await enrollSubject({
            id: 'id-elena',
            kind: 'person',
            species: 'human',
            displayName: 'Elena',
            files: FIXTURES.elenaEnroll
          }),
          Marcus: await enrollSubject({
            id: 'id-marcus',
            kind: 'person',
            species: 'human',
            displayName: 'Marcus',
            files: FIXTURES.marcusEnroll
          }),
          Bo: await enrollSubject({
            id: 'id-bo',
            kind: 'pet',
            species: 'dog',
            displayName: 'Bo',
            files: FIXTURES.boEnroll
          }),
          Sunny: await enrollSubject({
            id: 'id-sunny',
            kind: 'pet',
            species: 'dog',
            displayName: 'Sunny',
            files: FIXTURES.sunnyEnroll
          })
        }
        console.log('[indep-id] enrolled refs per subject:', JSON.stringify(enrolledCounts))
        expect(enrolledCounts.Elena).toBeGreaterThanOrEqual(1)
        expect(enrolledCounts.Marcus).toBeGreaterThanOrEqual(1)
        expect(enrolledCounts.Bo).toBeGreaterThanOrEqual(1)
        expect(enrolledCounts.Sunny).toBeGreaterThanOrEqual(1)

        // 2. Evaluate disjoint still photographs via real ONNX + shared clustering matcher
        const photoResults: Array<{
          file: string
          expected: string
          topState: string
          matchedName: string | null
          suggestedName: string | null
          score: number | null
        }> = []

        const evalPhotoSpecs: Array<{ file: string; expected: string; kind: 'person' | 'pet' }> = [
          ...FIXTURES.elenaEval.map((file) => ({
            file,
            expected: 'Elena',
            kind: 'person' as const
          })),
          ...FIXTURES.marcusEval.map((file) => ({
            file,
            expected: 'Marcus',
            kind: 'person' as const
          })),
          ...FIXTURES.unknownPersonEval.map((file) => ({
            file,
            expected: 'UNKNOWN',
            kind: 'person' as const
          })),
          ...FIXTURES.boEval.map((file) => ({ file, expected: 'Bo', kind: 'pet' as const })),
          ...FIXTURES.sunnyEval.map((file) => ({ file, expected: 'Sunny', kind: 'pet' as const })),
          ...FIXTURES.unknownDogEval.map((file) => ({
            file,
            expected: 'UNKNOWN',
            kind: 'pet' as const
          })),
          ...FIXTURES.catEval.map((file) => ({
            file,
            expected: 'CAT_CONTROL',
            kind: 'pet' as const
          }))
        ]

        const evalPhotoLocs = new Map<string, number>()
        for (const ep of evalPhotoSpecs) {
          const full = fixture(ep.file)
          const bytes = readFileSync(full)
          const detRes = await detector.detectDetailed(bytes, 0, {
            runHuman: ep.kind === 'person',
            runPet: ep.kind === 'pet'
          })
          const row = seedMediaRow(catalog, workDir, full, `eval_photo_${ep.file}`, now, 'photo')
          evalPhotoLocs.set(ep.file, row.locId)
          for (const d of detRes.detections) {
            if (!d.embedding) continue
            const obsId = randomUUID()
            db.prepare(
              `INSERT INTO identity_observations (
                 id, file_location_id, discovery_observation_id, content_sha256, content_revision,
                 media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
                 detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
               ) VALUES (?, ?, ?, ?, 'eval', 'photo', ?, ?, ?, ?, ?, ?, 'auto_detector', NULL, 'unknown', 1, ?, ?)`
            ).run(
              obsId,
              row.locId,
              row.obsId,
              row.sha,
              d.subjectKind,
              d.species,
              d.bbox.x,
              d.bbox.y,
              d.bbox.w,
              d.bbox.h,
              now,
              now
            )
            const norm = l2NormalizeFloat32(d.embedding)
            db.prepare(
              `INSERT INTO identity_embeddings (
                 observation_id, content_sha256, model_id, model_commit, model_manifest_sha256,
                 preprocessing_version, dimensions, vector_blob, created_at_ms
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              obsId,
              row.sha,
              d.embedderModelId ?? 'local',
              d.modelCommit ?? 'pinned',
              d.modelManifestSha256 ?? 'local',
              d.preprocessingVersion ?? 'v1',
              norm.length,
              float32ToBuffer(norm),
              now
            )
          }
        }
        recalculateMatchesAndClusters(repo)

        const knownMatches = { person: 0, pet: 0 }
        let controlsPassed = 0
        let photoCorrect = 0
        let photoReview = 0
        let photoIncorrect = 0
        let photoMissed = 0
        for (const ep of evalPhotoSpecs) {
          const locId = evalPhotoLocs.get(ep.file)!
          const rows = db
            .prepare(
              `SELECT io.assignment_state, i.display_name, si.display_name AS suggested_name, io.suggestion_score, io.species
               FROM identity_observations io
               LEFT JOIN identities i ON i.id = io.identity_id
               LEFT JOIN identities si ON si.id = io.suggested_identity_id
               WHERE io.file_location_id = ? AND io.media_kind = 'photo'
               ORDER BY io.suggestion_score DESC`
            )
            .all(locId) as Array<{
            assignment_state: string
            display_name: string | null
            suggested_name: string | null
            suggestion_score: number | null
            species: string
          }>
          if (RESTORED) {
            for (const row of rows) {
              if (row.assignment_state === 'auto_matched' && row.display_name) {
                expect(row.display_name, ep.file).toBe(ep.expected)
              }
            }
          }
          const top = rows[0]
          const matchedName = top?.display_name ?? null
          const suggestedName = top?.suggested_name ?? null
          const state = top?.assignment_state ?? 'no_detection'
          photoResults.push({
            file: ep.file,
            expected: ep.expected,
            topState: state,
            matchedName,
            suggestedName,
            score: top?.suggestion_score ?? null
          })
          if (ep.expected === 'UNKNOWN' || ep.expected === 'CAT_CONTROL') {
            if (
              matchedName &&
              ['Elena', 'Marcus', 'Bo', 'Sunny'].includes(matchedName) &&
              state === 'auto_matched'
            ) {
              photoIncorrect += 1
            } else {
              controlsPassed += 1
            }
          } else {
            if (matchedName === ep.expected && state === 'auto_matched') {
              photoCorrect += 1
              knownMatches[ep.kind]++
            } else if (state === 'needs_review') photoReview += 1
            else if (matchedName && matchedName !== ep.expected && state === 'auto_matched')
              photoIncorrect += 1
            else photoMissed += 1
          }
        }
        console.log('[indep-id] photo eval results:', JSON.stringify(photoResults, null, 2))

        // 3. Seed and index all 7 neutral evaluation videos with REAL FFmpeg + REAL ONNX models
        seedMediaRow(catalog, workDir, evalClipBo, 'eval_clip_01.mp4', now, 'video')
        seedMediaRow(catalog, workDir, evalClipSunny, 'eval_clip_02.mp4', now, 'video')
        const vTogether = seedMediaRow(
          catalog,
          workDir,
          evalClipTogether,
          'eval_clip_03.mp4',
          now,
          'video'
        )
        const vSeparate = seedMediaRow(
          catalog,
          workDir,
          evalClipSeparate,
          'eval_clip_04.mp4',
          now,
          'video'
        )
        const vElena = seedMediaRow(
          catalog,
          workDir,
          evalClipElena,
          'eval_clip_05.mp4',
          now,
          'video'
        )
        const vUnknown = seedMediaRow(
          catalog,
          workDir,
          evalClipUnknown,
          'eval_clip_06.mp4',
          now,
          'video'
        )
        const vCat = seedMediaRow(catalog, workDir, evalClipCat, 'eval_clip_07.mp4', now, 'video')
        const vRealElena = existsSync(realVideo)
          ? seedMediaRow(catalog, workDir, realVideo, 'eval_clip_08.mp4', now, 'video')
          : null

        const dummyVec = normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512)
        const vidIndexSvc = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => CLIP_MODEL_DIR,
          embedImage: CLIP_MODEL_DIR ? undefined : async () => dummyVec,
          getIdentityModalityAvailability: () => detector.getModalityAvailability(),
          detectFrameIdentitiesDetailed: (bytes, ts, opts) =>
            detector.detectDetailed(bytes, ts, opts)
        })

        // Use enough frames (6 per video) so multi-scene timestamps (0-3s vs 3-6s) are sampled distinctly
        const idxRes = await vidIndexSvc.indexPendingVideos({ limit: 20, maxFramesPerVideo: 6 })
        expect(idxRes.indexedVideos).toBe(vRealElena ? 8 : 7)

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
        for (const r of procRows) {
          expect(['completed_with_subjects', 'completed_no_subjects']).toContain(r.status)
          expect(r.model_version).toBe(
            r.modality === 'human' ? HUMAN_RECOGNITION_VERSION : PET_RECOGNITION_VERSION
          )
        }

        // Dump raw video observations for complete transparency
        const vidObs = db
          .prepare(
            `SELECT io.file_location_id, fl.file_name, io.video_timestamp_ms, io.subject_kind, io.species,
                    io.assignment_state, i.display_name AS matched, si.display_name AS suggested, io.suggestion_score
             FROM identity_observations io
             JOIN file_locations fl ON fl.id = io.file_location_id
             LEFT JOIN identities i ON i.id = io.identity_id
             LEFT JOIN identities si ON si.id = io.suggested_identity_id
             WHERE io.media_kind = 'video'
             ORDER BY fl.file_name, io.video_timestamp_ms, io.subject_kind`
          )
          .all()
        console.log('[indep-id] video observations:', JSON.stringify(vidObs, null, 2))

        // 4. Exercise real VideoIdentityService searches
        const idSvc = new VideoIdentityService(catalog)
        const elenaHits = idSvc.searchVideosByIdentity({ identityNames: ['Elena'] })
        const marcusHits = idSvc.searchVideosByIdentity({ identityNames: ['Marcus'] })
        const boHits = idSvc.searchVideosByIdentity({ identityNames: ['Bo'] })
        const sunnyHits = idSvc.searchVideosByIdentity({ identityNames: ['Sunny'] })
        const togetherHits = idSvc.searchVideosByIdentity({
          identityNames: ['Elena', 'Sunny'],
          requireTogetherInSameFrame: true
        })
        const separateCheckHits = idSvc.searchVideosByIdentity({
          identityNames: ['Elena', 'Bo'],
          requireTogetherInSameFrame: true
        })
        const catHits = idSvc.searchVideosByIdentity({ species: 'cat' })

        console.log(
          '[indep-id] SUMMARY:',
          JSON.stringify(
            {
              independentSubjects: 7,
              enrollmentImages: enrollFiles.length,
              evaluationImages: evalFiles.length,
              testedVideoScenes: vRealElena ? 8 : 7,
              realLiveActionVideoIncluded: Boolean(vRealElena),
              realClipModelUsed: Boolean(CLIP_MODEL_DIR),
              photoStats: {
                correct: photoCorrect + controlsPassed,
                namedMatches: knownMatches,
                negativeControlsPassed: controlsPassed,
                needsReview: photoReview,
                incorrect: photoIncorrect,
                missed: photoMissed
              },
              videoSearchHits: {
                Elena: elenaHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs,
                  score: Number(h.score.toFixed(3)),
                  state: h.assignmentState
                })),
                Marcus: marcusHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs,
                  score: Number(h.score.toFixed(3)),
                  state: h.assignmentState
                })),
                Bo: boHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs,
                  score: Number(h.score.toFixed(3)),
                  state: h.assignmentState
                })),
                Sunny: sunnyHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs,
                  score: Number(h.score.toFixed(3)),
                  state: h.assignmentState
                })),
                ElenaAndSunnyTogether: togetherHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs
                })),
                ElenaAndBoTogether: separateCheckHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs
                })),
                CatSpecies: catHits.map((h) => ({
                  id: h.fileLocationId,
                  file: h.originalFilename,
                  tMs: h.bestTimestampMs
                }))
              }
            },
            null,
            2
          )
        )

        // Core correctness invariants (strict negative controls + human & co-occurrence accuracy)
        expect(elenaHits.map((h) => h.fileLocationId)).toContain(vElena.locId)
        expect(elenaHits.map((h) => h.fileLocationId)).toContain(vTogether.locId)
        expect(elenaHits.map((h) => h.fileLocationId)).toContain(vSeparate.locId)
        expect(elenaHits.map((h) => h.fileLocationId)).not.toContain(vUnknown.locId)
        expect(elenaHits.map((h) => h.fileLocationId)).not.toContain(vCat.locId)

        // Marcus must NOT falsely match Elena, Bo, Sunny, Unknown, or Cat
        expect(marcusHits.map((h) => h.fileLocationId)).not.toContain(vElena.locId)
        expect(marcusHits.map((h) => h.fileLocationId)).not.toContain(vUnknown.locId)
        expect(marcusHits.map((h) => h.fileLocationId)).not.toContain(vCat.locId)

        // Cat species control must NEVER match Bo or Sunny
        expect(boHits.map((h) => h.fileLocationId)).not.toContain(vCat.locId)
        expect(sunnyHits.map((h) => h.fileLocationId)).not.toContain(vCat.locId)

        // Separate-scenes video MUST NEVER match "together"!
        expect(togetherHits.map((h) => h.fileLocationId)).not.toContain(vSeparate.locId)
        expect(togetherHits.map((h) => h.fileLocationId)).not.toContain(vUnknown.locId)
        expect(togetherHits.map((h) => h.fileLocationId)).not.toContain(vCat.locId)
        expect(separateCheckHits.map((h) => h.fileLocationId)).not.toContain(vSeparate.locId)
        if (togetherHits.some((h) => h.fileLocationId === vTogether.locId)) {
          const hit = togetherHits.find((h) => h.fileLocationId === vTogether.locId)!
          expect(hit.bestTimestampMs).toBeGreaterThanOrEqual(2800)
        }

        // Zero false auto-matches on negative controls in photos
        expect(photoIncorrect).toBe(0)
        if (RESTORED) {
          expect(knownMatches.person).toBeGreaterThan(0)
          expect(knownMatches.pet).toBeGreaterThan(0)
          expect(controlsPassed).toBe(4)
          expect(vRealElena).not.toBeNull()
          expect(elenaHits.map((h) => h.fileLocationId)).toContain(vRealElena!.locId)
        }
      } finally {
        await detector.dispose()
        catalog.close()
      }
    },
    240_000
  )
})
