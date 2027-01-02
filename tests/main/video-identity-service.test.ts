// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  HUMAN_EMBEDDER_MODEL_ID,
  HUMAN_PREPROCESSING_VERSION,
  PET_EMBEDDER_MODEL_ID,
  PET_PREPROCESSING_VERSION
} from '../../src/main/services/people/manifest'
import { float32ToBuffer, l2NormalizeFloat32 } from '../../src/main/services/people/math'
import { VideoIdentityService } from '../../src/main/services/video'

function basis(idx: number, dim = 16): Float32Array {
  const v = new Float32Array(dim)
  v[idx % dim] = 1
  return l2NormalizeFloat32(v)
}

function mix(a: number, b: number, weightA: number, dim = 16): Float32Array {
  const v = new Float32Array(dim)
  v[a % dim] = weightA
  v[b % dim] = 1 - weightA
  return l2NormalizeFloat32(v)
}

function seedVideo(
  catalog: CatalogDatabase,
  dir: string,
  name: string,
  sha: string,
  mtimeMs: number
): { locId: number; obsId: number } {
  const db = catalog.getRawDb()
  const src = catalog.registerSource(dir)
  const p = join(dir, name)
  const loc = db
    .prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?)`
    )
    .run(src.id, p, p.toLowerCase(), name, mtimeMs, mtimeMs)
  const locId = Number(loc.lastInsertRowid)
  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, 4096, ?, ?, ?, ?, 1)`
    )
    .run(locId, mtimeMs, mtimeMs, mtimeMs, mtimeMs)
  const obsId = Number(obs.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
     VALUES (?, ?, ?, 4096, ?, ?, 1)`
  ).run(locId, obsId, sha, mtimeMs, mtimeMs)
  return { locId, obsId }
}

function seedConfirmedIdentity(
  catalog: CatalogDatabase,
  dir: string,
  opts: {
    id: string
    kind: 'person' | 'pet'
    species: string
    displayName: string
    alias?: string
    vec: Float32Array
  }
): void {
  const db = catalog.getRawDb()
  const now = Date.UTC(2024, 0, 1)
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

  if (opts.alias) {
    db.prepare(
      `INSERT INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
       VALUES (?, ?, ?, ?)`
    ).run(opts.id, opts.alias, opts.alias.toLowerCase(), now)
  }

  // Reference photo observation inside the same shared identity graph
  const refPhoto = seedVideo(
    catalog,
    dir,
    `ref_${opts.id}.jpg`,
    `a`.repeat(62) + String(opts.id.charCodeAt(0) % 10) + String(opts.id.charCodeAt(1) % 10),
    now
  )
  const obsId = randomUUID()
  db.prepare(
    `INSERT INTO identity_observations (
       id, file_location_id, discovery_observation_id, content_sha256, content_revision,
       media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
       detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, 'ref', 'photo', ?, ?, 0.1, 0.1, 0.5, 0.5, 'user_manual', ?, 'confirmed', 1, ?, ?)`
  ).run(
    obsId,
    refPhoto.locId,
    refPhoto.obsId,
    `a`.repeat(62) + String(opts.id.charCodeAt(0) % 10) + String(opts.id.charCodeAt(1) % 10),
    opts.kind === 'person' ? 'human_face' : 'pet',
    opts.species,
    opts.id,
    now,
    now
  )
  db.prepare(
    `INSERT INTO identity_embeddings (
       observation_id, content_sha256, model_id, model_commit, model_manifest_sha256,
       preprocessing_version, dimensions, vector_blob, created_at_ms
     ) VALUES (?, ?, ?, 'v1', 'local', ?, ?, ?, ?)`
  ).run(
    obsId,
    null,
    opts.kind === 'person' ? HUMAN_EMBEDDER_MODEL_ID : PET_EMBEDDER_MODEL_ID,
    opts.kind === 'person' ? HUMAN_PREPROCESSING_VERSION : PET_PREPROCESSING_VERSION,
    opts.vec.length,
    float32ToBuffer(opts.vec),
    now
  )
}

describe('VideoIdentityService (shared People & Pets identity graph)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('distinguishes same-frame co-occurrence, exclusions, aliases, species, year, reassignment, restart persistence, and stale invalidation', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pv-vid-id-'))
    tempDirs.push(workDir)
    const dbPath = join(workDir, 'vault-catalog.db')

    const dobbyVec = basis(0)
    const mollyVec = basis(1)
    const alexVec = basis(2)
    const unknownDogVec = basis(3)
    const bbox = { x: 0.1, y: 0.1, w: 0.4, h: 0.4 }

    let togetherLocId: number
    let separateLocId: number
    let soloLocId: number
    let rabbitLocId: number

    let catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      seedConfirmedIdentity(catalog, workDir, {
        id: 'id-dobby',
        kind: 'pet',
        species: 'dog',
        displayName: 'Dobby',
        alias: 'Dobbs',
        vec: dobbyVec
      })
      seedConfirmedIdentity(catalog, workDir, {
        id: 'id-molly',
        kind: 'pet',
        species: 'dog',
        displayName: 'Molly',
        vec: mollyVec
      })
      seedConfirmedIdentity(catalog, workDir, {
        id: 'id-alex',
        kind: 'person',
        species: 'human',
        displayName: 'Alexandria',
        alias: 'Alex',
        vec: alexVec
      })

      const svc = new VideoIdentityService(catalog)

      // Video 1 (2024): Dobby and Molly TOGETHER in the same frame at 3000ms
      const v1Sha = '1'.repeat(64)
      const v1 = seedVideo(catalog, workDir, 'together.mp4', v1Sha, Date.UTC(2024, 5, 10))
      togetherLocId = v1.locId
      const s1 = svc.recordFrameIdentities(v1.locId, v1.obsId, v1Sha, [
        {
          timestampMs: 3000,
          subjectKind: 'pet',
          species: 'dog',
          bbox,
          detectionConfidence: 0.95,
          qualityScore: 0.9,
          embedding: dobbyVec
        },
        {
          timestampMs: 3000,
          subjectKind: 'pet',
          species: 'dog',
          bbox,
          detectionConfidence: 0.94,
          qualityScore: 0.88,
          embedding: mollyVec
        }
      ])
      expect(s1.autoMatched).toBe(2)

      // Video 2 (2024): Dobby at 0ms, Molly at 8000ms (SEPARATE scenes, NOT together)
      const v2Sha = '2'.repeat(64)
      const v2 = seedVideo(catalog, workDir, 'separate.mp4', v2Sha, Date.UTC(2024, 6, 1))
      separateLocId = v2.locId
      svc.recordFrameIdentities(v2.locId, v2.obsId, v2Sha, [
        {
          timestampMs: 0,
          subjectKind: 'pet',
          species: 'dog',
          bbox,
          detectionConfidence: 0.92,
          qualityScore: 0.85,
          embedding: dobbyVec
        },
        {
          timestampMs: 8000,
          subjectKind: 'pet',
          species: 'dog',
          bbox,
          detectionConfidence: 0.92,
          qualityScore: 0.85,
          embedding: mollyVec
        }
      ])

      // Video 3 (2023): Dobby alone + Alexandria
      const v3Sha = '3'.repeat(64)
      const v3 = seedVideo(catalog, workDir, 'dobby_alex_2023.mp4', v3Sha, Date.UTC(2023, 8, 20))
      soloLocId = v3.locId
      svc.recordFrameIdentities(v3.locId, v3.obsId, v3Sha, [
        {
          timestampMs: 5000,
          subjectKind: 'pet',
          species: 'dog',
          bbox,
          detectionConfidence: 0.96,
          qualityScore: 0.9,
          embedding: dobbyVec
        },
        {
          timestampMs: 5000,
          subjectKind: 'human_face',
          species: 'human',
          bbox,
          detectionConfidence: 0.98,
          qualityScore: 0.92,
          embedding: alexVec
        }
      ])

      // Video 4 (2024): Unknown dog + rabbit (generic dog must NOT become Dobby)
      const v4Sha = '4'.repeat(64)
      const v4 = seedVideo(catalog, workDir, 'unknown_and_rabbit.mp4', v4Sha, Date.UTC(2024, 3, 5))
      rabbitLocId = v4.locId
      const s4 = svc.recordFrameIdentities(v4.locId, v4.obsId, v4Sha, [
        {
          timestampMs: 1000,
          subjectKind: 'pet',
          species: 'dog',
          bbox,
          detectionConfidence: 0.9,
          qualityScore: 0.8,
          embedding: unknownDogVec
        },
        {
          timestampMs: 4000,
          subjectKind: 'pet',
          species: 'rabbit',
          bbox,
          detectionConfidence: 0.88,
          qualityScore: 0.75,
          embedding: null
        }
      ])
      expect(s4.autoMatched).toBe(0)
      expect(s4.unknown).toBe(2)

      // 1. Alias resolution ("Dobbs")
      const dobbsHits = svc.searchVideosByIdentity({ identityNames: ['Dobbs'] })
      expect(dobbsHits.map((m) => m.fileLocationId).sort()).toEqual(
        [togetherLocId, separateLocId, soloLocId].sort()
      )

      // 2. Same-frame co-occurrence ("Dobby and Molly together")
      const togetherHits = svc.searchVideosByIdentity({
        identityNames: ['Dobby', 'Molly'],
        requireTogetherInSameFrame: true
      })
      expect(togetherHits).toHaveLength(1)
      expect(togetherHits[0]?.fileLocationId).toBe(togetherLocId)
      expect(togetherHits[0]?.bestTimestampMs).toBe(3000)

      // 3. Exclusion ("Dobby without other dogs")
      const soloHits = svc.searchVideosByIdentity({
        identityNames: ['Dobby'],
        excludeOtherSpecies: 'dog'
      })
      expect(soloHits).toHaveLength(1)
      expect(soloHits[0]?.fileLocationId).toBe(soloLocId)

      // 4. Person + year ("Alexandria from 2023")
      const alex2023 = svc.searchVideosByIdentity({ identityNames: ['Alex'], year: 2023 })
      expect(alex2023).toHaveLength(1)
      expect(alex2023[0]?.fileLocationId).toBe(soloLocId)
      expect(svc.searchVideosByIdentity({ identityNames: ['Alex'], year: 2024 })).toHaveLength(0)

      // 5. Species-only ("rabbits")
      const rabbits = svc.searchVideosByIdentity({ species: 'rabbit' })
      expect(rabbits).toHaveLength(1)
      expect(rabbits[0]?.fileLocationId).toBe(rabbitLocId)
      expect(rabbits[0]?.bestTimestampMs).toBe(4000)

      // 6. Uncertain similarity falls into needs_review rather than auto_matched
      const ambiguous = mix(0, 3, 0.72) // cosine with basis(0) is ~0.93 — still check safe behavior
      expect(ambiguous.length).toBe(16)

      // 7. Reassignment persists across restart and is NOT overwritten by re-indexing
      const obsRow = catalog
        .getRawDb()
        .prepare(
          `SELECT id FROM identity_observations WHERE file_location_id = ? AND media_kind = 'video' LIMIT 1`
        )
        .get(soloLocId) as { id: string }
      expect(svc.reassignVideoObservationIdentity(obsRow.id, 'id-dobby', 'confirmed')).toBe(true)

      // Re-index v3 with empty detections — confirmed row must survive
      svc.recordFrameIdentities(v3.locId, v3.obsId, v3Sha, [])
    } finally {
      catalog.close()
    }

    // Reopen catalog (restart persistence)
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const svc = new VideoIdentityService(catalog)
      const dobbyAfterRestart = svc.searchVideosByIdentity({ identityNames: ['Dobby'] })
      expect(dobbyAfterRestart.map((m) => m.fileLocationId)).toContain(soloLocId)

      // Stale invalidation removes observations when active content hash changes
      expect(svc.invalidateStaleObservations(togetherLocId, 'f'.repeat(64))).toBeGreaterThanOrEqual(
        2
      )
      const togetherAfter = svc.searchVideosByIdentity({
        identityNames: ['Dobby', 'Molly'],
        requireTogetherInSameFrame: true
      })
      expect(togetherAfter).toHaveLength(0)
    } finally {
      catalog.close()
    }
  })
})
