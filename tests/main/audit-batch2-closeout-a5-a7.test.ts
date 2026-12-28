// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { replaceDocumentVisualEmbeddings } from '../../src/main/services/catalog/document-visual-repository'
import { DocumentVisualSearchCoordinator } from '../../src/main/services/documents/visual-search-coordinator'
import { OnnxMediaWorkerClient } from '../../src/main/services/onnx/media-inference-client'
import { removeMatchSpan } from '../../src/main/services/search/photo-query-parser'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'
import { addCalendarMonths, addCalendarMonthsLocal } from '../../src/shared/date-utils'

function makeUnitVec(seedIndex: number, dims = 512): Float32Array {
  const arr = new Float32Array(dims)
  arr[seedIndex % dims] = 1
  return normalizeEmbeddingVector(arr, dims)
}

describe('Audit Batch 2 Closeout (A5, A6, A7)', () => {
  const tempDirs: string[] = []
  const clients: OnnxMediaWorkerClient[] = []

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.shutdown().catch(() => undefined)
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  describe('A5 — Calendar month arithmetic & positional match span removal', () => {
    it('clamps leap days and month-end dates accurately when adding calendar months', () => {
      expect(addCalendarMonths('2020-02-29', 12)).toBe('2021-02-28')
      expect(addCalendarMonths('2020-02-29', 48)).toBe('2024-02-29')
      expect(addCalendarMonths('2020-01-31', 1)).toBe('2020-02-29')
      expect(addCalendarMonths('2021-01-31', 1)).toBe('2021-02-28')
      expect(addCalendarMonths('2024-03-31', -1)).toBe('2024-02-29')
      expect(addCalendarMonths('2023-03-31', -1)).toBe('2023-02-28')
      expect(addCalendarMonths('2024-01-15', -2)).toBe('2023-11-15')
      expect(addCalendarMonthsLocal(2020, 2, 29, 12)).toEqual({
        year: 2021,
        month1: 2,
        day: 28
      })
    })

    it('rejects invalid calendar dates and non-integer month offsets', () => {
      expect(() => addCalendarMonths('2023-02-29', 1)).toThrow(RangeError)
      expect(() => addCalendarMonths('2024-13-01', 1)).toThrow(RangeError)
      expect(() => addCalendarMonths('not-a-date', 1)).toThrow(RangeError)
      expect(() => addCalendarMonthsLocal(2024, 1, 15, 1.5)).toThrow(RangeError)
    })

    it('removes only the matched span at match.index when tokens repeat', () => {
      const text = '2024 trip in 2024'
      const match = /\bin\s+2024\b/.exec(text)
      expect(match).not.toBeNull()
      expect(removeMatchSpan(text, match!).trim()).toBe('2024 trip')
    })
  })

  describe('A6 — embedClipText AbortSignal & DocumentVisualSearchCoordinator cancellation', () => {
    it('rejects pre-aborted and in-flight embedClipText calls and discards stale worker responses', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pv-clip-abort-'))
      tempDirs.push(dir)
      const fakeWorker = join(dir, 'fake-clip-worker.cjs')
      writeFileSync(
        fakeWorker,
        `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (req) => {
  if (req.type === 'release') {
    parentPort.postMessage({ id: req.id, ok: true, result: null });
    return;
  }
  const delay = req.queryText === 'slow' ? 200 : 10;
  setTimeout(() => {
    parentPort.postMessage({ id: req.id, ok: true, result: new Float32Array([req.id, 1, 2]) });
  }, delay);
});
`,
        'utf8'
      )

      const client = new OnnxMediaWorkerClient({ workerScriptPath: fakeWorker, idleReleaseMs: 0 })
      clients.push(client)

      const pre = new AbortController()
      pre.abort()
      await expect(client.embedClipText('m', 'fast', pre.signal)).rejects.toMatchObject({
        name: 'AbortError'
      })

      const inflight = new AbortController()
      const slowPromise = client.embedClipText('m', 'slow', inflight.signal)
      setTimeout(() => inflight.abort(), 20)
      await expect(slowPromise).rejects.toMatchObject({ name: 'AbortError' })
      expect(client.getPendingCount()).toBe(0)

      // Subsequent request succeeds cleanly (stale response from aborted request discarded)
      const next = await client.embedClipText('m', 'fast')
      expect(next).toBeInstanceOf(Float32Array)
      expect(next?.[1]).toBe(1)
    })

    it('returns cancelled:true without matches on pre-aborted and mid-query aborted searchByText', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pv-doc-cancel-'))
      tempDirs.push(dir)
      const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        const now = Date.now()
        const source = catalog.registerSource(dir)
        const docPath = join(dir, 'sample.pdf')
        writeFileSync(docPath, Buffer.from('%PDF-1.4\n'))
        const loc = db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            source.id,
            docPath,
            docPath.toLowerCase(),
            'sample.pdf',
            '.pdf',
            'document',
            now,
            now
          )
        const locId = Number(loc.lastInsertRowid)
        const obs = db
          .prepare(
            `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
             VALUES (?, ?, ?, ?, ?, ?, 1)`
          )
          .run(locId, 9, now, now, now, now)
        const obsId = Number(obs.lastInsertRowid)
        db.prepare(
          `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        ).run(locId, obsId, 'a'.repeat(64), 9, now, now)

        const vec = makeUnitVec(12)
        const coord = new DocumentVisualSearchCoordinator({
          catalog,
          getModelInstallDir: () => null,
          embedText: async (_q, signal) => {
            await new Promise((r) => setTimeout(r, 40))
            if (signal?.aborted) {
              const err = new Error('aborted')
              err.name = 'AbortError'
              throw err
            }
            return vec
          }
        })

        replaceDocumentVisualEmbeddings(db, {
          fileLocationId: locId,
          discoveryObservationId: obsId,
          contentSha256: 'a'.repeat(64),
          contentRevision: `rev:${obsId}`,
          modelMeta: coord.getModelMeta(),
          embeddings: [{ sourceKind: 'pdf_page', pageNumber: 1, imageRef: 'page:1', vector: vec }]
        })

        // Pre-aborted
        const pre = new AbortController()
        pre.abort()
        const preRes = await coord.searchByText('buffalo', { signal: pre.signal })
        expect(preRes.cancelled).toBe(true)
        expect(preRes.modelReady).toBe(true)
        expect(preRes.matches).toEqual([])
        expect(preRes.totalCount).toBe(0)

        // Mid-embedQuery abort
        const mid = new AbortController()
        setTimeout(() => mid.abort(), 10)
        const midRes = await coord.searchByText('buffalo', { signal: mid.signal })
        expect(midRes.cancelled).toBe(true)
        expect(midRes.matches).toEqual([])
        expect(midRes.hasMore).toBe(false)

        // Fresh retry succeeds
        const okRes = await coord.searchByText('buffalo')
        expect(okRes.cancelled).toBeUndefined()
        expect(okRes.totalCount).toBe(1)
        expect(okRes.matches[0]?.fileLocationId).toBe(locId)
      } finally {
        catalog.close()
      }
    })
  })

  describe('A5 — Duplicate display names, identical person/pet names, repeated names, leap-day puppy', () => {
    it('returns all matching videos across duplicate names, disambiguates via selectedIdentityIds, and deduplicates repeated names', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pv-dup-names-'))
      tempDirs.push(dir)
      const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        const now = Date.now()
        const source = catalog.registerSource(dir)

        const addVideo = (name: string, sha: string, captureIso: string | null) => {
          const p = join(dir, name)
          writeFileSync(p, Buffer.from('mp4'))
          const loc = db
            .prepare(
              `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
               VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?)`
            )
            .run(source.id, p, p.toLowerCase(), name, now, now)
          const locId = Number(loc.lastInsertRowid)
          const obs = db
            .prepare(
              `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
               VALUES (?, 3, ?, ?, ?, ?, 1)`
            )
            .run(locId, now, now, now, now)
          const obsId = Number(obs.lastInsertRowid)
          db.prepare(
            `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
             VALUES (?, ?, ?, 3, ?, ?, 1)`
          ).run(locId, obsId, sha, now, now)
          if (captureIso) {
            const [y, m, d] = captureIso.split('-').map(Number)
            db.prepare(
              `INSERT INTO video_media_metadata (file_location_id, discovery_observation_id, content_sha256, container_format, duration_ms, capture_date_ms, capture_calendar_date, capture_date_source, is_playable_structure, inspected_at_ms)
               VALUES (?, ?, ?, 'mp4', 10000, ?, ?, 'embedded_metadata', 1, ?)`
            ).run(locId, obsId, sha, new Date(y!, m! - 1, d!, 12, 0, 0).getTime(), captureIso, now)
          }
          return { locId, obsId, sha }
        }

        const vPersonMax = addVideo('max_person.mp4', '1'.repeat(64), '2024-05-01')
        const vDogMax = addVideo('max_dog.mp4', '2'.repeat(64), '2024-05-02')
        const vLeapOk = addVideo('leap_ok.mp4', '3'.repeat(64), '2021-02-27')
        const vLeapExactYear = addVideo('leap_mar1.mp4', '4'.repeat(64), '2021-03-01')
        const vLeapFeb28 = addVideo('leap_feb28.mp4', '5'.repeat(64), '2021-02-28')

        const insId = db.prepare(
          `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, is_hidden, is_ignored_unknown, recognition_enabled, birth_precision, birth_date_iso, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 1, 0, 0, 1, ?, ?, ?, ?)`
        )
        insId.run('id-max-person', 'person', 'human', 'Max', 'max', 'unknown', null, now, now)
        insId.run('id-max-dog', 'pet', 'dog', 'Max', 'max', 'exact', '2020-02-29', now, now)

        const insObs = db.prepare(
          `INSERT INTO identity_observations (id, file_location_id, discovery_observation_id, content_sha256, content_revision, media_kind, video_timestamp_ms, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h, detection_source, detector_model_id, detector_version, detection_confidence, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 'video', 1000, ?, ?, 0.1, 0.1, 0.3, 0.3, 'user_manual', 'manual', 'v1', 1.0, ?, 'confirmed', 1, ?, ?)`
        )
        insObs.run(
          'o1',
          vPersonMax.locId,
          vPersonMax.obsId,
          vPersonMax.sha,
          `sha256:${vPersonMax.sha}`,
          'human_face',
          'human',
          'id-max-person',
          now,
          now
        )
        insObs.run(
          'o2',
          vDogMax.locId,
          vDogMax.obsId,
          vDogMax.sha,
          `sha256:${vDogMax.sha}`,
          'pet',
          'dog',
          'id-max-dog',
          now,
          now
        )
        insObs.run(
          'o3',
          vLeapOk.locId,
          vLeapOk.obsId,
          vLeapOk.sha,
          `sha256:${vLeapOk.sha}`,
          'pet',
          'dog',
          'id-max-dog',
          now,
          now
        )
        insObs.run(
          'o4',
          vLeapExactYear.locId,
          vLeapExactYear.obsId,
          vLeapExactYear.sha,
          `sha256:${vLeapExactYear.sha}`,
          'pet',
          'dog',
          'id-max-dog',
          now,
          now
        )
        insObs.run(
          'o5',
          vLeapFeb28.locId,
          vLeapFeb28.obsId,
          vLeapFeb28.sha,
          `sha256:${vLeapFeb28.sha}`,
          'pet',
          'dog',
          'id-max-dog',
          now,
          now
        )

        const svc = new VideoVisualIndexService({
          catalog,
          userDataDir: dir,
          getModelInstallDir: () => null
        })

        // Identical person & pet name "Max": returns ALL matches + ambiguousIdentities
        const bothMax = await svc.searchVideos('Max')
        expect(bothMax.totalCount).toBe(5)
        expect(bothMax.ambiguousIdentities).toHaveLength(1)
        expect(bothMax.ambiguousIdentities?.[0]?.candidates).toHaveLength(2)

        // Narrowing via selectedIdentityIds isolates person Max
        const onlyPerson = await svc.searchVideos('Max', { selectedIdentityIds: ['id-max-person'] })
        expect(onlyPerson.totalCount).toBe(1)
        expect(onlyPerson.matches[0]?.originalFilename).toBe('max_person.mp4')
        expect(onlyPerson.ambiguousIdentities).toBeUndefined()

        // Repeated identical name ("Max and Max") deduplicates cleanly (no CLIP fallback!)
        const repeated = await svc.searchVideos('Max and Max', {
          selectedIdentityIds: ['id-max-person']
        })
        expect(repeated.totalCount).toBe(1)
        expect(repeated.matches[0]?.originalFilename).toBe('max_person.mp4')

        // Leap-day puppy born 2020-02-29: < 12 months clamps to 2021-02-28 (excludes 2021-02-28 AND 2021-03-01, includes 2021-02-27)
        const puppy = await svc.searchVideos('Max as a puppy', {
          selectedIdentityIds: ['id-max-dog']
        })
        expect(puppy.matches.map((m) => m.originalFilename)).toEqual(['leap_ok.mp4'])

        // Combined ISO date + filename token query must not drift match indices
        const combinedIso = await svc.searchVideos('2024-05-01 max_person.mp4')
        expect(combinedIso.matches.map((m) => m.originalFilename)).toEqual(['max_person.mp4'])

        // ISO range + filename token query
        const combinedRange = await svc.searchVideos('2024-05-01 to 2024-05-02 max_dog.mp4')
        expect(combinedRange.matches.map((m) => m.originalFilename)).toEqual(['max_dog.mp4'])

        // Year keyword + filename token query
        const combinedYear = await svc.searchVideos('before 2025 max_dog.mp4')
        expect(combinedYear.matches.map((m) => m.originalFilename)).toEqual(['max_dog.mp4'])
      } finally {
        catalog.close()
      }
    })
  })
})
