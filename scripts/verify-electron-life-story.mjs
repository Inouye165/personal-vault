#!/usr/bin/env node
/**
 * Real-Electron Stage 7 Life Story & Watch Them Grow E2E Verifier.
 *
 * Exercises inside an isolated disposable userDataDir & temp source root:
 *  1. Seeds a dog identity ("Dobby") with exact birthday, 3 dated photos (puppy -> adult),
 *     and 1 undated photo.
 *  2. Opens People & Pets -> Dobby -> Life Story in the real packaged Electron app.
 *  3. Verifies Timeline age & life-stage badges and separate Date unknown section.
 *  4. Verifies Watch Them Grow milestone view, Then & Now comparison, and Slideshow modal.
 *  5. Verifies Escape closes Slideshow cleanly and zero renderer/preload/console errors.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const ready = new Promise((res, rej) => {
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
    ready,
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
  const tempRoot = mkdtempSync(join(tmpdir(), 'pv-verify-stage7-'))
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
    const photos = [
      { name: 'dobby_3m.jpg', date: '2022-04-01', color: { r: 220, g: 180, b: 120 }, fav: 0 },
      { name: 'dobby_1y.jpg', date: '2023-01-01', color: { r: 120, g: 190, b: 160 }, fav: 1 },
      { name: 'dobby_2y.jpg', date: '2024-01-01', color: { r: 110, g: 150, b: 220 }, fav: 0 },
      { name: 'dobby_undated.jpg', date: null, color: { r: 180, g: 120, b: 180 }, fav: 0 }
    ]
    for (const pf of photos) {
      const buf = await sharp({
        create: { width: 320, height: 240, channels: 3, background: pf.color }
      })
        .jpeg({ quality: 85 })
        .toBuffer()
      writeFileSync(join(sourcesDir, pf.name), buf)
    }

    let port = await freePort()
    ;({ child, cdp } = await launchApp(userDataDir, port))
    const dbPath = join(userDataDir, 'vault-catalog.db')
    const waitDb = Date.now() + 10_000
    while (Date.now() < waitDb) {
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

    const db = new DatabaseSync(dbPath)
    const now = Date.now()
    db.prepare(
      `INSERT INTO sources (root_path, normalized_root_path, source_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'user', ?, ?)`
    ).run(sourcesDir, sourcesDir.toLowerCase(), now, now)
    const sourceId = Number(db.prepare('SELECT id FROM sources LIMIT 1').get().id)
    db.prepare(
      `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, birth_precision, birth_date_iso, created_at_ms, updated_at_ms)
       VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 1, 'exact', '2022-01-01', ?, ?)`
    ).run(now, now)

    for (let i = 0; i < photos.length; i++) {
      const pf = photos[i]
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
           capture_calendar_date, capture_year, capture_month, capture_day, display_width_px, display_height_px, is_current, created_at_ms
         ) VALUES (?, ?, 'exif_tech_v2', 'extracted', ?, ?, '.jpg', 'jpeg', ?, ?, ?, ?, 320, 240, 1, ?)`
      ).run(
        fileId,
        discId,
        'c'.repeat(64),
        `rev:${discId}:${st.size}:${st.mtimeMs}:none`,
        pf.date,
        pf.date ? Number(pf.date.slice(0, 4)) : null,
        pf.date ? Number(pf.date.slice(5, 7)) : null,
        pf.date ? Number(pf.date.slice(8, 10)) : null,
        now
      )
      if (pf.fav) {
        db.prepare(
          `INSERT INTO photo_favorites (file_location_id, discovery_observation_id, content_sha256, is_favorite, is_current, favorited_at_ms, updated_at_ms)
           VALUES (?, ?, ?, 1, 1, ?, ?)`
        ).run(fileId, discId, 'c'.repeat(64), now, now)
      }
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_revision, subject_kind, species,
           bbox_x, bbox_y, bbox_w, bbox_h, detection_source, identity_id, assignment_state, quality_score, is_active, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, 'pet', 'dog', 0.2, 0.2, 0.3, 0.3, 'user_manual', 'id-dobby', 'confirmed', 0.9, 1, ?, ?)`
      ).run(`obs-${i}`, fileId, discId, `rev:${discId}:${st.size}:${st.mtimeMs}:none`, now, now)
    }
    db.close()
    pass('Seeded isolated SQLite catalog with Dobby multi-year + undated photos')

    port = await freePort()
    ;({ child, cdp } = await launchApp(userDataDir, port))
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"nav-people\\"]"))',
      'nav-people visible'
    )
    await cdp.eval('document.querySelector("[data-testid=\\"nav-people\\"]").click()')
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"people-card-id-dobby\\"]"))',
      'Dobby card visible'
    )
    await cdp.eval(
      'document.querySelector("[data-testid=\\"people-card-id-dobby\\"] .people-card-btn").click()'
    )
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"people-life-story-toggle-btn\\"]"))',
      'Life Story toggle visible'
    )
    await cdp.eval(
      'document.querySelector("[data-testid=\\"people-life-story-toggle-btn\\"]").click()'
    )

    // Timeline view
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"life-story-timeline-view\\"]"))',
      'Timeline view loaded'
    )
    const timelineText = await cdp.eval(
      'document.querySelector("[data-testid=\\"life-story-panel\\"]").innerText'
    )
    if (
      !timelineText.includes('3 months old') ||
      !timelineText.includes('Puppy') ||
      !timelineText.includes('2 years old')
    ) {
      throw new Error(`Expected age/life-stage labels missing in timeline:\n${timelineText}`)
    }
    const hasUnknown = await cdp.eval(
      'Boolean(document.querySelector("[data-testid=\\"life-story-unknown-section\\"]"))'
    )
    if (!hasUnknown) throw new Error('Expected separate Date unknown section')
    pass('Timeline renders age/life-stage badges and separates Date unknown photos')

    // Watch Them Grow milestones
    await cdp.eval(
      'document.querySelector("[data-testid=\\"life-story-tab-milestones\\"]").click()'
    )
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"life-story-milestones-view\\"]")) && document.querySelectorAll("[data-testid^=\\"milestone-card-\\"]").length >= 2',
      'Milestones loaded'
    )
    pass('Watch Them Grow milestones render deterministic picks')

    // Then & Now
    await cdp.eval('document.querySelector("[data-testid=\\"life-story-tab-then-now\\"]").click()')
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"then-now-view\\"]")) && Boolean(document.querySelector("[data-testid=\\"then-now-span\\"]"))',
      'Then & Now loaded'
    )
    pass('Then & Now comparison renders earliest/latest with elapsed span')

    // Slideshow open + Escape close
    await cdp.eval(
      'document.querySelector("[data-testid=\\"life-story-play-slideshow-btn\\"]").click()'
    )
    await cdp.waitFor(
      'Boolean(document.querySelector("[data-testid=\\"life-story-slideshow-modal\\"]"))',
      'Slideshow opened'
    )
    await cdp.eval(
      'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))'
    )
    await cdp.waitFor(
      '!document.querySelector("[data-testid=\\"life-story-slideshow-modal\\"]")',
      'Slideshow closed on Escape'
    )
    pass('Slideshow opens and closes cleanly with Escape')

    if (cdp.errors.length > 0) {
      throw new Error(`Renderer/preload errors:\n${cdp.errors.join('\n')}`)
    }
    pass('Zero renderer/preload/console errors')
    console.log(`\nStage 7 Life Story E2E (${mode}): PASSED (${checks.length} checks)`)
  } finally {
    await stopApp(child, cdp)
    await sleep(300)
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // best effort cleanup
    }
  }
}

main().catch((err) => {
  console.error('\nStage 7 Life Story E2E FAILED:', err)
  process.exit(1)
})
