#!/usr/bin/env node
/**
 * Stage 8 C3 — Deterministic synthetic scale benchmark (1k, 10k, 50k photos).
 * Measures SQLite catalog cold/warm open, pagination, identity lookup,
 * multi-identity search, age-filtered query, RSS memory, and EXPLAIN QUERY PLAN
 * without touching any personal photos or production data.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { CatalogDatabase } from '../src/main/services/catalog/database.ts'

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = sorted[Math.floor(sorted.length / 2)] ?? 0
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
  return { medianMs: Number(mid.toFixed(2)), p95Ms: Number(p95.toFixed(2)) }
}

function runScale(count) {
  const dir = mkdtempSync(join(tmpdir(), `pv-bench-${count}-`))
  const dbPath = join(dir, 'vault-catalog.db')
  try {
    const tOpen0 = performance.now()
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const coldOpenMs = Number((performance.now() - tOpen0).toFixed(2))
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const sourceId = Number(
        db
          .prepare(
            `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?);`
          )
          .run('D:\\synthetic', 'd:\\synthetic', now, now).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, birth_date_iso, birth_precision, created_at_ms, updated_at_ms)
         VALUES ('dobby', 'pet', 'dog', 'Dobby', 'dobby', '2022-05-01', 'exact', ?, ?),
                ('molly', 'pet', 'dog', 'Molly', 'molly', '2021-01-10', 'exact', ?, ?);`
      ).run(now, now, now, now)

      const insFile = db.prepare(
        `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, '.jpg', 'photo', ?, ?);`
      )
      const insObs = db.prepare(
        `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
         VALUES (?, 204800, ?, ?, ?, ?, 1);`
      )
      const insMeta = db.prepare(
        `INSERT INTO photo_technical_metadata (
           file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
           content_revision, recorded_extension, capture_calendar_date, created_at_ms, is_current
         ) VALUES (?, ?, 'v1', 'extracted', 'rev-1', '.jpg', ?, ?, 1);`
      )
      const insIdObs = db.prepare(
        `INSERT INTO identity_observations (id, file_location_id, discovery_observation_id, content_revision, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h, detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 'rev-1', 'pet', 'dog', 0.1, 0.1, 0.4, 0.4, 'user_manual', ?, 'confirmed', 1, ?, ?);`
      )

      db.exec('BEGIN IMMEDIATE;')
      for (let i = 0; i < count; i++) {
        const p = `D:\\synthetic\\img_${i}.jpg`
        const fid = Number(
          insFile.run(sourceId, p, p.toLowerCase(), `img_${i}.jpg`, now, now).lastInsertRowid
        )
        const oid = Number(insObs.run(fid, now, now, now, now).lastInsertRowid)
        if (i % 10 !== 0) {
          const year = 2021 + (i % 5)
          const month = String((i % 12) + 1).padStart(2, '0')
          const day = String((i % 28) + 1).padStart(2, '0')
          insMeta.run(fid, oid, `${year}-${month}-${day}`, now)
        }
        if (i % 4 === 0) insIdObs.run(`o-d-${i}`, fid, oid, 'dobby', now, now)
        if (i % 6 === 0) insIdObs.run(`o-m-${i}`, fid, oid, 'molly', now, now)
      }
      db.exec('COMMIT;')
    } finally {
      catalog.close()
    }

    const tWarm0 = performance.now()
    const warm = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const warmOpenMs = Number((performance.now() - tWarm0).toFixed(2))
      const pageSamples = []
      const singleIdSamples = []
      const multiIdSamples = []
      const ageSamples = []
      for (let r = 0; r < 11; r++) {
        let t = performance.now()
        warm
          .prepare(
            `SELECT id FROM file_locations WHERE category = 'photo' ORDER BY id DESC LIMIT 100 OFFSET ?;`
          )
          .all(r * 50)
        pageSamples.push(performance.now() - t)

        t = performance.now()
        warm
          .prepare(
            `SELECT file_location_id FROM identity_observations WHERE identity_id = 'dobby' AND is_active = 1 LIMIT 200;`
          )
          .all()
        singleIdSamples.push(performance.now() - t)

        t = performance.now()
        warm
          .prepare(
            `
          SELECT o1.file_location_id
          FROM identity_observations o1
          JOIN identity_observations o2 ON o2.file_location_id = o1.file_location_id
          WHERE o1.identity_id = 'dobby' AND o1.is_active = 1
            AND o2.identity_id = 'molly' AND o2.is_active = 1
          LIMIT 200;
        `
          )
          .all()
        multiIdSamples.push(performance.now() - t)

        t = performance.now()
        warm
          .prepare(
            `
          SELECT m.file_location_id
          FROM identity_observations o
          JOIN photo_technical_metadata m ON m.file_location_id = o.file_location_id AND m.is_current = 1
          WHERE o.identity_id = 'dobby' AND o.is_active = 1
            AND m.capture_calendar_date >= '2022-05-01'
            AND m.capture_calendar_date < '2023-05-01'
          ORDER BY m.capture_calendar_date ASC
          LIMIT 200;
        `
          )
          .all()
        ageSamples.push(performance.now() - t)
      }

      const plan = warm
        .prepare(
          `EXPLAIN QUERY PLAN SELECT file_location_id FROM identity_observations WHERE identity_id = 'dobby' AND is_active = 1;`
        )
        .all()
      const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1))

      return {
        photos: count,
        coldOpenMs,
        warmOpenMs,
        pagination: stats(pageSamples),
        identityLookup: stats(singleIdSamples),
        multiIdentity: stats(multiIdSamples),
        ageFiltered: stats(ageSamples),
        rssMb,
        identityIndexPlan: plan.map((r) => r.detail)
      }
    } finally {
      warm.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const results = [1000, 10000, 50000].map(runScale)
console.log(JSON.stringify(results, null, 2))
