#!/usr/bin/env node
/**
 * Personal Vault — Isolated 5,000+ Item Home Performance Benchmark
 *
 * Seeds an isolated temp catalog.db (never touches D:\organizer or production),
 * launches real Electron in headless TEST_MODE against it, and measures:
 * - Electron ready + initial Home overview IPC latency
 * - HomeService.getSecondary latency (memories, docs, suggestions, backup status)
 * - Named identity deterministic lookup latency
 * - Main & Renderer RSS / JS Heap memory footprint
 *
 * Usage: node scripts/benchmark-home.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close(() => resolvePort(addr.port))
    })
  })
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGKILL')
  }
}

async function findPageTarget(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.url && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch {
      // wait
    }
    await sleep(150)
  }
  throw new Error('Timed out waiting for Electron page target')
}

function connectCdp(wsUrl) {
  return new Promise((resolveCdp, reject) => {
    const ws = new WebSocket(wsUrl)
    let seq = 1
    const pending = new Map()
    ws.onerror = () => reject(new Error('WebSocket CDP connection error'))
    ws.onmessage = (msg) => {
      const data = JSON.parse(String(msg.data))
      if (data.id && pending.has(data.id)) {
        const { ok, bad } = pending.get(data.id)
        pending.delete(data.id)
        data.error ? bad(new Error(data.error.message)) : ok(data.result)
      }
    }
    ws.onopen = () =>
      resolveCdp({
        send: (method, params = {}) =>
          new Promise((ok, bad) => {
            const id = seq++
            pending.set(id, { ok, bad })
            ws.send(JSON.stringify({ id, method, params }))
          }),
        close: () => ws.close()
      })
  })
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'evaluate failed'
    )
  }
  return result.result?.value
}

async function withElectronSession(userDataDir, fn) {
  const port = await freePort()
  const mainJs = join(rootDir, 'out', 'main', 'index.js')
  if (!existsSync(mainJs)) {
    throw new Error('out/main/index.js missing. Run npm run build first.')
  }
  const child = spawn(
    electronPath,
    ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`],
    {
      cwd: rootDir,
      env: { ...process.env, TEST_MODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }
  )
  let cdp = null
  try {
    const t0 = performance.now()
    const target = await findPageTarget(port, Date.now() + 30_000)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    while (Date.now() < t0 + 20_000) {
      const ready = await evaluate(cdp, 'Boolean(window.api && document.querySelector("nav"))')
      if (ready) break
      await sleep(100)
    }
    const readyMs = Number((performance.now() - t0).toFixed(1))
    return await fn(cdp, readyMs)
  } finally {
    try {
      cdp?.close()
    } catch {
      // ignore
    }
    killTree(child)
    await sleep(300)
  }
}

function seedSyntheticCatalog(dbPath, fakeRootDir) {
  const db = new DatabaseSync(dbPath)
  const now = Date.now()
  const today = new Date()

  db.exec('BEGIN TRANSACTION;')
  try {
    const srcRes = db
      .prepare(
        `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?)`
      )
      .run(fakeRootDir, fakeRootDir.toLowerCase(), now, now)
    const sourceId = Number(srcRes.lastInsertRowid)

    const insertLoc = db.prepare(
      `INSERT INTO file_locations (
        source_id, original_path, normalized_path, file_name, extension,
        category, media_kind, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const insertDisc = db.prepare(
      `INSERT INTO discovery_observations (
        file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
        inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
    )
    const insertHash = db.prepare(
      `INSERT INTO hash_observations (
        file_location_id, discovery_observation_id, sha256,
        observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    const insertVideo = db.prepare(
      `INSERT INTO video_media_metadata (
        file_location_id, discovery_observation_id, container_format,
        video_codec, audio_codec, duration_ms, width_px, height_px, inspected_at_ms
      ) VALUES (?, ?, 'mp4', 'avc1', 'mp4a', 12000, 1920, 1080, ?)`
    )
    const insertFav = db.prepare(
      `INSERT INTO photo_favorites (
        file_location_id, discovery_observation_id, content_sha256,
        is_favorite, is_current, favorited_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, 1, 1, ?, ?)`
    )
    const insertTechMeta = db.prepare(
      `INSERT INTO photo_technical_metadata (
        file_location_id, discovery_observation_id, parser_recipe_version,
        extraction_status, content_sha256, content_revision, recorded_extension,
        capture_calendar_date, capture_utc_epoch_ms, created_at_ms, is_current
      ) VALUES (?, ?, 'exif_tech_v2', 'extracted', ?, ?, '.jpg', ?, ?, ?, 1)`
    )

    const photoEntries = []
    // 4,500 photos across 6 years + "On this day" dates
    for (let i = 0; i < 4500; i++) {
      const yearsAgo = i < 60 ? (i % 5) + 1 : i % 6
      const capObj = new Date(
        today.getFullYear() - yearsAgo,
        i < 60 ? today.getMonth() : i % 12,
        i < 60 ? today.getDate() : (i % 27) + 1,
        12,
        i % 60
      )
      const capDate = capObj.getTime()
      const calDate = `${capObj.getFullYear()}-${String(capObj.getMonth() + 1).padStart(2, '0')}-${String(capObj.getDate()).padStart(2, '0')}`
      const fileName = `photo_${String(i).padStart(5, '0')}.jpg`
      const origPath = join(fakeRootDir, 'photos', fileName)
      const locRes = insertLoc.run(
        sourceId,
        origPath,
        origPath.toLowerCase(),
        fileName,
        '.jpg',
        'photo',
        'photo',
        now - i * 1000,
        now - i * 1000
      )
      const locId = Number(locRes.lastInsertRowid)
      const discRes = insertDisc.run(
        locId,
        120_000 + i,
        capDate,
        now - i * 1000,
        capDate,
        now - i * 1000,
        now
      )
      const discId = Number(discRes.lastInsertRowid)
      const sha = createHashHex(i)
      insertHash.run(locId, discId, sha, 120_000 + i, now - i * 1000, now)
      insertTechMeta.run(locId, discId, sha, `rev:${discId}`, calDate, capDate, now)
      if (i % 45 === 0) insertFav.run(locId, discId, sha, now - i * 100, now - i * 100)
      photoEntries.push({ locId, discId, sha })
    }

    // 150 videos
    for (let i = 0; i < 150; i++) {
      const capDate = now - (i + 1) * 86_400_000
      const fileName = `clip_${String(i).padStart(4, '0')}.mp4`
      const origPath = join(fakeRootDir, 'videos', fileName)
      const locRes = insertLoc.run(
        sourceId,
        origPath,
        origPath.toLowerCase(),
        fileName,
        '.mp4',
        'photo',
        'video',
        now - i * 5000,
        now - i * 5000
      )
      const locId = Number(locRes.lastInsertRowid)
      const discRes = insertDisc.run(
        locId,
        2_500_000 + i,
        capDate,
        capDate,
        capDate,
        now - i * 5000,
        now
      )
      insertVideo.run(locId, Number(discRes.lastInsertRowid), now)
    }

    // 450 documents
    for (let i = 0; i < 450; i++) {
      const fileName = `statement_${String(i).padStart(4, '0')}.pdf`
      const origPath = join(fakeRootDir, 'docs', fileName)
      const locRes = insertLoc.run(
        sourceId,
        origPath,
        origPath.toLowerCase(),
        fileName,
        '.pdf',
        'document',
        'document',
        now - i * 3000,
        now - i * 3000
      )
      const locId = Number(locRes.lastInsertRowid)
      insertDisc.run(
        locId,
        48_000 + i,
        now - i * 100_000,
        now - i * 50_000,
        null,
        now - i * 3000,
        now
      )
    }

    // 30 named identities + 600 confirmed observations
    const insertIdentity = db.prepare(
      `INSERT INTO identities (
        id, kind, species, display_name, normalized_name, is_named, birth_precision,
        recognition_enabled, is_hidden, is_ignored_unknown, is_pinned,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 1, 'unknown', 1, 0, 0, ?, ?, ?)`
    )
    const insertObs = db.prepare(
      `INSERT INTO identity_observations (
        id, file_location_id, discovery_observation_id, content_revision, subject_kind, species,
        bbox_x, bbox_y, bbox_w, bbox_h, detection_source, identity_id,
        assignment_state, quality_score, detection_confidence, is_active,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 0.2, 0.2, 0.3, 0.3, 'user_manual', ?, 'confirmed', 0.9, 0.95, 1, ?, ?)`
    )

    for (let p = 0; p < 30; p++) {
      const id = `bench-id-${p}`
      const isPet = p % 4 === 0
      const name = p === 0 ? 'Dobby' : `Person ${p + 1}`
      insertIdentity.run(
        id,
        isPet ? 'pet' : 'person',
        isPet ? 'dog' : 'human',
        name,
        name.toLowerCase(),
        p < 4 ? 1 : 0,
        now - p * 10_000,
        now - p * 10_000
      )
      for (let k = 0; k < 20; k++) {
        const entry = photoEntries[(p * 20 + k) % photoEntries.length]
        insertObs.run(
          `bench-obs-${p}-${k}`,
          entry.locId,
          entry.discId,
          `rev:${entry.discId}`,
          isPet ? 'pet' : 'human_face',
          isPet ? 'dog' : 'human',
          id,
          now,
          now
        )
      }
    }

    // 8 Collections
    const insertCol = db.prepare(
      `INSERT INTO collections (name, normalized_name, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?)`
    )
    const insertMember = db.prepare(
      `INSERT INTO collection_memberships (
        collection_id, file_location_id, discovery_observation_id, content_sha256,
        is_current, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 1, ?, ?)`
    )
    for (let c = 0; c < 8; c++) {
      const colName = `Annual Highlights ${2019 + c}`
      const colRes = insertCol.run(colName, colName.toLowerCase(), now, now)
      const colId = Number(colRes.lastInsertRowid)
      for (let m = 0; m < 25; m++) {
        const entry = photoEntries[(c * 30 + m) % photoEntries.length]
        insertMember.run(colId, entry.locId, entry.discId, entry.sha, now, now)
      }
    }

    db.exec('COMMIT;')
  } catch (err) {
    db.exec('ROLLBACK;')
    throw err
  } finally {
    db.close()
  }
}

function createHashHex(n) {
  return String(n).padStart(64, 'a')
}

async function main() {
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-bench-home-'))
  const userDataDir = join(workRoot, 'profile')
  const fakeRoot = join(workRoot, 'synthetic-library')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(fakeRoot, { recursive: true })

  try {
    // 1. Initialize empty catalog schema via Electron once
    await withElectronSession(userDataDir, async () => true)

    // 2. Seed 5,100 catalog items directly into userDataDir/vault-catalog.db
    const catalogPath = join(userDataDir, 'vault-catalog.db')
    seedSyntheticCatalog(catalogPath, fakeRoot)

    // 3. Relaunch Electron and measure real startup + Home IPCs + tab transitions + memory
    const metrics = await withElectronSession(userDataDir, async (cdp, startupReadyMs) => {
      const bench = await evaluate(
        cdp,
        `(async () => {
          const ovSamples = [];
          const secSamples = [];
          const lookupSamples = [];
          for (let i = 0; i < 10; i++) {
            const t0 = performance.now();
            const ov = await window.api.homeGetOverview({});
            ovSamples.push(performance.now() - t0);
            if (i === 0 && (!ov || ov.recentMedia.datedItems.length === 0)) {
              throw new Error('Expected non-empty overview in 5,100-item catalog');
            }
          }
          for (let i = 0; i < 10; i++) {
            const t0 = performance.now();
            await window.api.homeGetSecondary({});
            secSamples.push(performance.now() - t0);
          }
          for (let i = 0; i < 10; i++) {
            const t0 = performance.now();
            const res = await window.api.lookupNamedIdentities({ query: 'Dobby', limit: 12 });
            lookupSamples.push(performance.now() - t0);
            if (i === 0 && res.items.length === 0) {
              throw new Error('Expected Dobby match in benchmark catalog');
            }
          }

          // Measure Home -> Photos -> People & Pets -> Documents -> Home navigation
          const tNavStart = performance.now();
          document.querySelector('[data-testid="nav-photos"]')?.click();
          await new Promise((r) => setTimeout(r, 120));
          document.querySelector('[data-testid="nav-people"]')?.click();
          await new Promise((r) => setTimeout(r, 120));
          document.querySelector('[data-testid="nav-documents"]')?.click();
          await new Promise((r) => setTimeout(r, 120));
          document.querySelector('[data-testid="nav-home"]')?.click();
          await new Promise((r) => setTimeout(r, 120));
          const navRoundTripMs = performance.now() - tNavStart;

          const jsHeapUsedMiB = performance.memory
            ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2))
            : null;
          return { ovSamples, secSamples, lookupSamples, navRoundTripMs, jsHeapUsedMiB };
        })()`
      )

      const summarize = (arr) => {
        const sorted = [...arr].sort((a, b) => a - b)
        return {
          p50Ms: Number(sorted[Math.floor(sorted.length * 0.5)].toFixed(2)),
          p95Ms: Number(
            sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)].toFixed(2)
          ),
          maxMs: Number(sorted[sorted.length - 1].toFixed(2))
        }
      }

      return {
        catalogItems: 5100,
        startupReadyMs,
        homeGetOverview: summarize(bench.ovSamples),
        homeGetSecondary: summarize(bench.secSamples),
        lookupNamedIdentities: summarize(bench.lookupSamples),
        navCycle4TabsWithSettlingMs: Number(bench.navRoundTripMs.toFixed(1)),
        rendererJsHeapUsedMiB: bench.jsHeapUsedMiB
      }
    })

    console.log(JSON.stringify(metrics, null, 2))
  } finally {
    try {
      rmSync(workRoot, { recursive: true, force: true })
    } catch {
      // ignore cleanup locks
    }
  }
}

main().catch((err) => {
  console.error('[benchmark:home] FAILED:', err)
  process.exit(1)
})
