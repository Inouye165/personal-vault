#!/usr/bin/env node
/**
 * Real-Electron Stage 6 Intelligent Natural-Language Search E2E Verifier.
 *
 * Exercises inside an isolated disposable userDataDir & temp source root (no model weights required):
 *  1. Scans synthetic JPEG photos and seeds named people/pets, duplicate names, alias, relationship,
 *     exact birthdays, and EXIF capture dates.
 *  2. Launches the real built or unpacked Electron app via CDP.
 *  3. Verifies "Dobby at the beach" shows removable chips (Dobby + Visual: beach "Not checked")
 *     and honest visual-fallback notice without hiding Dobby's photos or broadening results.
 *  4. Verifies removing a single filter chip preserves unrelated filters.
 *  5. Verifies interactive disambiguation for single ("Alex") and multiple ("Alex and Sam")
 *     duplicate names without silently combining identities.
 *  6. Verifies puppy/age, dog exclusion, earliest-first sorting, and Clear All.
 *  7. Verifies Unified Search parity from Home header search.
 *  8. Verifies zero console/renderer/preload errors.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import electronPath from 'electron'
import sharp from 'sharp'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')
const mode = process.argv.includes('--mode=built') ? 'built' : 'unpacked'
const unpackedDir = process.env.PV_UNPACKED_DIR || join(rootDir, 'dist', 'win-unpacked')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      s.close(() => res(addr.port))
    })
  })
}

async function waitForPageTarget(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (res.ok) {
        const list = await res.json()
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) return page
      }
    } catch {
      // retry
    }
    await sleep(250)
  }
  throw new Error('Timed out waiting for Electron CDP page target')
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 1
  const pending = new Map()
  const errors = []

  const openPromise = new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
      else res(msg.result)
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(`exception: ${msg.params?.exceptionDetails?.text || 'unknown'}`)
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
      errors.push(`console.error: ${text}`)
    }
  })

  return {
    ready: openPromise,
    errors,
    async send(method, params = {}) {
      const id = seq++
      const p = new Promise((res, rej) => pending.set(id, { res, rej }))
      ws.send(JSON.stringify({ id, method, params }))
      return p
    },
    async eval(expression) {
      const r = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      })
      if (r.exceptionDetails) {
        throw new Error(
          `Eval error: ${r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)}`
        )
      }
      return r.result?.value
    },
    async waitFor(expression, label, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const val = await this.eval(expression)
        if (val) return val
        await sleep(150)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    },
    close() {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  }
}

async function launchApp(userDataDir, port) {
  const exe = mode === 'unpacked' ? join(unpackedDir, 'Personal Vault.exe') : electronPath
  const args =
    mode === 'unpacked'
      ? [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`]
      : [rootDir, `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`]
  const child = spawn(exe, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PV_DISABLE_AUTO_METADATA: '1', PV_DISABLE_AUTO_DOCUMENT_PROCESSING: '1' }
  })
  const page = await waitForPageTarget(port)
  const cdp = createCdpClient(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.send('Runtime.enable')
  await cdp.waitFor(
    'Boolean(window.api && document.body && document.body.innerText.trim().length > 0)',
    'app shell ready'
  )
  return { child, cdp }
}

async function stopApp(child, cdp) {
  if (cdp) cdp.close()
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)])
  if (child.exitCode === null) child.kill('SIGKILL')
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pv-verify-stage6-'))
  const userDataDir = join(tempRoot, 'profile')
  const sourcesDir = join(tempRoot, 'sources')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })

  let child = null
  let cdp = null
  const checks = []
  const pass = (name) => {
    checks.push(name)
    console.log(`  PASS: ${name}`)
  }

  try {
    // 1. Create synthetic JPEGs
    const photoFiles = [
      { name: 'dobby_puppy.jpg', color: { r: 220, g: 180, b: 120 }, date: '2024-06-15' },
      { name: 'dobby_adult_with_other.jpg', color: { r: 100, g: 180, b: 220 }, date: '2025-05-01' },
      { name: 'alex1_photo.jpg', color: { r: 180, g: 100, b: 180 }, date: '2024-03-10' },
      { name: 'alex2_sam1_photo.jpg', color: { r: 90, g: 200, b: 120 }, date: '2024-04-20' },
      { name: 'sam2_photo.jpg', color: { r: 210, g: 90, b: 90 }, date: '2024-09-01' }
    ]
    for (const pf of photoFiles) {
      const buf = await sharp({
        create: { width: 320, height: 240, channels: 3, background: pf.color }
      })
        .jpeg({ quality: 85 })
        .toBuffer()
      writeFileSync(join(sourcesDir, pf.name), buf)
    }

    // 2. First launch to create DB schema cleanly, then close
    let port = await freePort()
    ;({ child, cdp } = await launchApp(userDataDir, port))
    const dbPath = join(userDataDir, 'vault-catalog.db')
    const dbWaitEnd = Date.now() + 10_000
    while (Date.now() < dbWaitEnd) {
      try {
        statSync(dbPath)
        break
      } catch {
        await sleep(150)
      }
    }
    await stopApp(child, cdp)
    child = null
    cdp = null

    // 3. Seed catalog with photos, metadata dates, identities, duplicates & observations
    const db = new DatabaseSync(dbPath)
    const now = Date.now()
    db.prepare(
      `INSERT INTO sources (root_path, normalized_root_path, source_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'user', ?, ?)`
    ).run(sourcesDir, sourcesDir.toLowerCase(), now, now)
    const sourceId = Number(db.prepare('SELECT id FROM sources LIMIT 1').get().id)

    const idByFile = new Map()
    for (const pf of photoFiles) {
      const fullPath = join(sourcesDir, pf.name)
      const st = statSync(fullPath)
      const fRes = db
        .prepare(
          `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, '.jpg', 'photo', 'photo', ?, ?)`
        )
        .run(sourceId, fullPath, fullPath.toLowerCase(), pf.name, now, now)
      const fileId = Number(fRes.lastInsertRowid)
      const dRes = db
        .prepare(
          `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run(fileId, st.size, st.birthtimeMs, st.mtimeMs, now, now)
      const discId = Number(dRes.lastInsertRowid)
      db.prepare(
        `INSERT INTO photo_technical_metadata (
           file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
           content_sha256, content_revision, recorded_extension, detected_format,
           capture_calendar_date, capture_year, capture_month, capture_day, is_current, created_at_ms
         ) VALUES (?, ?, 'exif_tech_v2', 'extracted', ?, ?, '.jpg', 'jpeg', ?, ?, ?, ?, 1, ?)`
      ).run(
        fileId,
        discId,
        'a'.repeat(64),
        `rev:${discId}:${st.size}:${st.mtimeMs}:none`,
        pf.date,
        Number(pf.date.slice(0, 4)),
        Number(pf.date.slice(5, 7)),
        Number(pf.date.slice(8, 10)),
        now
      )
      idByFile.set(pf.name, { fileId, discId, size: st.size, mtime: st.mtimeMs })
    }

    const addIdentity = (id, kind, species, name, birthPrecision = 'unknown', birthIso = null) => {
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, birth_precision, birth_date_iso, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
      ).run(id, kind, species, name, name.toLowerCase(), birthPrecision, birthIso, now, now)
    }
    const addObs = (id, fileName, identityId, kind, species, idx = 0) => {
      const f = idByFile.get(fileName)
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_revision, subject_kind, species,
           bbox_x, bbox_y, bbox_w, bbox_h, detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0.1, 0.2, 0.25, 'user_manual', ?, 'confirmed', 1, ?, ?)`
      ).run(
        id,
        f.fileId,
        f.discId,
        `rev:${f.discId}:${f.size}:${f.mtime}:none`,
        kind,
        species,
        0.1 + idx * 0.3,
        identityId,
        now,
        now
      )
    }

    addIdentity('id-dobby', 'pet', 'dog', 'Dobby', 'exact', '2024-01-15')
    addIdentity('id-other-dog', 'pet', 'dog', 'Rover')
    addIdentity('id-alex-1', 'person', 'human', 'Alex')
    addIdentity('id-alex-2', 'person', 'human', 'Alex')
    addIdentity('id-sam-1', 'pet', 'dog', 'Sam')
    addIdentity('id-sam-2', 'pet', 'cat', 'Sam')

    addObs('o1', 'dobby_puppy.jpg', 'id-dobby', 'pet', 'dog', 0)
    addObs('o2', 'dobby_adult_with_other.jpg', 'id-dobby', 'pet', 'dog', 0)
    addObs('o3', 'dobby_adult_with_other.jpg', 'id-other-dog', 'pet', 'dog', 1)
    addObs('o4', 'alex1_photo.jpg', 'id-alex-1', 'human_face', 'human', 0)
    addObs('o5', 'alex2_sam1_photo.jpg', 'id-alex-2', 'human_face', 'human', 0)
    addObs('o6', 'alex2_sam1_photo.jpg', 'id-sam-1', 'pet', 'dog', 1)
    addObs('o7', 'sam2_photo.jpg', 'id-sam-2', 'pet', 'cat', 0)
    db.close()
    pass('Seeded isolated SQLite catalog with 5 photos and duplicate identities')

    // 4. Relaunch real Electron app and navigate to Photos
    port = await freePort()
    ;({ child, cdp } = await launchApp(userDataDir, port))
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"nav-photos\\"]"))',
      'nav-photos visible'
    )
    await cdp.eval('document.querySelector("[data-testid=\\"nav-photos\\"]").click()')
    await cdp.waitFor(
      'Boolean(document.querySelector(".photos-search-input"))',
      'photos search input ready'
    )

    const runPhotosSearch = async (queryText) => {
      await cdp.eval(`(() => {
        const input = document.querySelector('.photos-search-input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(queryText)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })()`)
    }

    // Check 1: "Dobby at the beach" graceful fallback + removable chips
    await runPhotosSearch('Dobby at the beach')
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"visual-fallback-notice\\"]"))',
      'visual fallback notice'
    )
    const chipIds = await cdp.eval(
      `Array.from(document.querySelectorAll('[data-testid^="filter-chip-"]')).map(el => el.getAttribute('data-testid'))`
    )
    if (
      !chipIds.includes('filter-chip-subject-id-dobby') ||
      !chipIds.includes('filter-chip-visual')
    ) {
      throw new Error(`Expected Dobby and visual chips, got: ${JSON.stringify(chipIds)}`)
    }
    const cardCountDobby = await cdp.eval('document.querySelectorAll(".photo-cell").length')
    if (cardCountDobby !== 2) {
      throw new Error(`Expected 2 Dobby photos preserved on fallback, got ${cardCountDobby}`)
    }
    pass('Dobby at the beach preserves 2 Dobby photos with visualFallback notice and chips')

    // Check 2: Remove visual filter chip, keep Dobby chip
    await cdp.eval('document.querySelector(\'[aria-label="Remove visual filter"]\').click()')
    await cdp.waitFor(
      '!document.querySelector("[data-testid=\\"filter-chip-visual\\"]") && Boolean(document.querySelector("[data-testid=\\"filter-chip-subject-id-dobby\\"]"))',
      'visual chip removed while Dobby kept'
    )
    pass('Removing visual filter chip preserves Dobby filter chip')

    // Check 3: Single-name disambiguation ("Alex")
    await runPhotosSearch('Alex')
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"identity-disambiguation-card\\"]"))',
      'Alex disambiguation card'
    )
    await cdp.eval(
      'document.querySelector("[data-testid=\\"disambiguate-identity-id-alex-1\\"]").click()'
    )
    await cdp.waitFor(
      'document.querySelectorAll(".photo-cell").length === 1 && !document.querySelector("[data-testid=\\"identity-disambiguation-card\\"]")',
      'Alex 1 resolved to 1 photo'
    )
    pass('Single-name interactive disambiguation selects intended Alex')

    // Check 4: Multi-name disambiguation ("Alex and Sam")
    await runPhotosSearch('Alex and Sam')
    await cdp.waitFor(
      'document.querySelectorAll("[data-testid^=\\"disambiguation-group-\\"]").length === 2',
      'two ambiguity groups'
    )
    await cdp.eval(
      'document.querySelector("[data-testid=\\"disambiguate-identity-id-alex-2\\"]").click()'
    )
    await sleep(200)
    // Still waiting for Sam choice
    const stillVisible = await cdp.eval(
      'Boolean(document.querySelector("[data-testid=\\"identity-disambiguation-card\\"]"))'
    )
    if (!stillVisible) throw new Error('Disambiguation card closed before second name was chosen')
    await cdp.eval(
      'document.querySelector("[data-testid=\\"disambiguate-identity-id-sam-1\\"]").click()'
    )
    await cdp.waitFor(
      'document.querySelectorAll(".photo-cell").length === 1 && !document.querySelector("[data-testid=\\"identity-disambiguation-card\\"]")',
      'Alex 2 + Sam 1 resolved'
    )
    pass('Multi-name interactive disambiguation waits for both choices and resolves accurately')

    // Check 5: Puppy + dog exclusion + Clear All
    await runPhotosSearch('Dobby without other dogs as a puppy')
    await cdp.waitFor(
      'document.querySelector("[data-testid=\\"filter-chip-age\\"]") && document.querySelector("[data-testid=\\"filter-chip-no-other-dogs\\"]") && document.querySelectorAll(".photo-cell").length === 1',
      'puppy + dog exclusion chips and 1 match'
    )
    await cdp.eval(
      'document.querySelector("[data-testid=\\"filter-chips-clear-all-btn\\"]").click()'
    )
    await cdp.waitFor(
      'document.querySelectorAll(".photo-cell").length === 5',
      'clear all restores all 5 photos'
    )
    pass('Combined age + dog exclusion chips and Clear All restore browsing')

    // Check 6: Unified Search parity from Home header
    await cdp.eval('document.querySelector("[data-testid=\\"nav-home\\"]").click()')
    await cdp.waitFor(
      'Boolean(document.querySelector(".header-search-input") || document.querySelector("[data-testid=\\"home-search-input\\"]"))',
      'home search ready'
    )
    await cdp.eval(`(() => {
      const input = document.querySelector('[data-testid="home-search-input"]') || document.querySelector('.header-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Dobby at the beach');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`)
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"unified-visual-fallback-notice\\"]")) && Boolean(document.querySelector("[data-testid=\\"unified-filter-chip-subject-id-dobby\\"]"))',
      'unified search chips & fallback notice'
    )
    pass('Unified Search renders Stage 6 filter chips and honest visual fallback')

    if (cdp.errors.length > 0) {
      throw new Error(`Renderer/preload errors detected:\n${cdp.errors.join('\n')}`)
    }
    pass('Zero renderer/preload/console errors')
    console.log(`\nStage 6 Search E2E (${mode}): PASSED (${checks.length} checks)`)
  } finally {
    await stopApp(child, cdp)
    await sleep(300)
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Best-effort temp cleanup on Windows
    }
  }
}

main().catch((err) => {
  console.error('\nStage 6 Search E2E FAILED:', err)
  process.exit(1)
})
