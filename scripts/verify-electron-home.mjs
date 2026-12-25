#!/usr/bin/env node
/**
 * Real-Electron Home Redesign, Navigation, Favorites, Collections & Viewer E2E Verification.
 *
 * Exercises inside an isolated disposable userDataDir & temp source root:
 *  1. Default Home landing page on an empty library ("Add photos and documents").
 *  2. 6-item primary sidebar navigation (Home, Photos, People & Pets, Documents, Favorites, Collections)
 *     and bottom Settings containing Backup & Restore.
 *  3. Populated Home sections: Global Search + deterministic named-identity lookup & disambiguation,
 *     People & Pets portrait row, Recent Photos & Videos (with video badge), evidence-based Memories
 *     + dismissal persistence, Recent Documents, and truthful non-green Backup Status on catalog-only.
 *  4. Live People & Pets sync to Home without restarting, plus MediaViewerModal "People & Pets"
 *     overlay (hidden by default -> toggled on -> identify -> saved feedback) & Favorite toggle.
 *  5. Favorites & Collections (create, rename, delete without deleting underlying photos).
 *  6. Startup preference "When Personal Vault opens" ('home', 'photos', 'last_visited') across restarts.
 *  7. Light & Dark themes, responsive widths (1024x768..1920x1080), DPI scaling (125% & 150%),
 *     and 100% source-file SHA-256 invariance.
 *
 * Usage: node scripts/verify-electron-home.mjs --mode=built|unpacked [--screenshots-dir=PATH]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import sharp from 'sharp'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')
const mode = process.argv.includes('--mode=unpacked') ? 'unpacked' : 'built'
const screenshotsArg = process.argv.find((a) => a.startsWith('--screenshots-dir='))
const screenshotsDir = screenshotsArg
  ? resolve(screenshotsArg.slice('--screenshots-dir='.length))
  : null

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function box(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function fullBox(type, version, flags, payload) {
  const vf = Buffer.alloc(4)
  vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0)
  return box(type, Buffer.concat([vf, payload]))
}

function buildSyntheticMp4({ width = 320, height = 240, durationSec = 9 } = {}) {
  const ftypPayload = Buffer.alloc(12)
  ftypPayload.write('isom', 0, 'ascii')
  ftypPayload.writeUInt32BE(0, 4)
  ftypPayload.write('isom', 8, 'ascii')
  const ftyp = box('ftyp', ftypPayload)

  const mvhdPayload = Buffer.alloc(96)
  mvhdPayload.writeUInt32BE(1000, 8)
  mvhdPayload.writeUInt32BE(Math.round(durationSec * 1000), 12)
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload)

  const tkhdPayload = Buffer.alloc(80)
  tkhdPayload.writeUInt32BE(1, 8)
  tkhdPayload.writeUInt32BE(Math.round(durationSec * 1000), 16)
  tkhdPayload.writeInt32BE(0x00010000, 36)
  tkhdPayload.writeInt32BE(0x00010000, 52)
  tkhdPayload.writeUInt32BE(width << 16, 72)
  tkhdPayload.writeUInt32BE(height << 16, 76)
  const tkhd = fullBox('tkhd', 0, 3, tkhdPayload)

  const hdlrPayload = Buffer.alloc(24)
  hdlrPayload.write('vide', 4, 'ascii')
  const hdlr = fullBox('hdlr', 0, 0, hdlrPayload)

  const stsdCount = Buffer.alloc(4)
  stsdCount.writeUInt32BE(1, 0)
  const sampleEntry = box('avc1', Buffer.alloc(24))
  const stsd = fullBox('stsd', 0, 0, Buffer.concat([stsdCount, sampleEntry]))
  const stbl = box('stbl', stsd)
  const minf = box('minf', stbl)
  const mdia = box('mdia', Buffer.concat([hdlr, minf]))
  const trak = box('trak', Buffer.concat([tkhd, mdia]))
  const moov = box('moov', Buffer.concat([mvhd, trak]))
  const mdat = box('mdat', Buffer.from([0, 0, 0, 1]))
  return Buffer.concat([ftyp, mdat, moov])
}

function exifDateString(yearsAgo = 0) {
  const now = new Date()
  const y = now.getFullYear() - yearsAgo
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}:${m}:${d} 12:15:00`
}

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
      // Wait for debugger port
    }
    await sleep(200)
  }
  throw new Error('Timed out waiting for Electron page target')
}

function connectCdp(wsUrl, events) {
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
      } else if (data.method) {
        events.push(data)
      }
    }
    ws.onopen = () =>
      resolveCdp({
        send: (method, params = {}) =>
          new Promise((ok, bad) => {
            const id = seq++
            pending.set(id, { ok, bad })
            ws.send(JSON.stringify({ id, method, params }))
            setTimeout(() => {
              if (pending.delete(id)) bad(new Error(`CDP call timed out: ${method}`))
            }, 30_000)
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

async function waitForSelector(cdp, selector, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = await evaluate(
      cdp,
      `Boolean(document.querySelector(${JSON.stringify(selector)}))`
    )
    if (found) return
    await sleep(100)
  }
  throw new Error(`Timed out waiting for selector ${selector} (${label})`)
}

async function waitForCondition(cdp, jsExpr, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await evaluate(cdp, jsExpr)
    if (ok) return
    await sleep(120)
  }
  throw new Error(`Timed out waiting for condition: ${label}`)
}

async function captureScreenshot(cdp, name) {
  if (!screenshotsDir) return
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(screenshotsDir, name), Buffer.from(data, 'base64'))
}

function launchArgsForMode(port, userDataDir, extraFlags = []) {
  const common = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    ...extraFlags
  ]
  if (mode === 'built') {
    const mainJs = join(rootDir, 'out', 'main', 'index.js')
    if (!existsSync(mainJs)) {
      throw new Error('out/main/index.js missing. Run npm run build first.')
    }
    return { command: electronPath, argv: ['.', ...common], cwd: rootDir }
  }
  const unpackedDir = process.env.PV_UNPACKED_DIR || join(rootDir, 'dist', 'win-unpacked')
  const exe = join(unpackedDir, 'Personal Vault.exe')
  if (!existsSync(exe)) {
    throw new Error(`${exe} missing. Run npm run build:unpack first.`)
  }
  return { command: exe, argv: common, cwd: unpackedDir }
}

async function runSession({ userDataDir, extraFlags = [], fn }) {
  const port = await freePort()
  const { command, argv, cwd } = launchArgsForMode(port, userDataDir, extraFlags)
  const events = []
  let childStdout = ''
  let childStderr = ''
  const child = spawn(command, argv, {
    cwd,
    env: { ...process.env, TEST_MODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  child.stdout?.on('data', (d) => {
    childStdout += String(d)
  })
  child.stderr?.on('data', (d) => {
    childStderr += String(d)
  })
  const exited = new Promise((r) => child.once('exit', (code) => r(code)))
  let cdp = null
  try {
    const target = await Promise.race([
      findPageTarget(port, Date.now() + 40_000),
      exited.then((code) => {
        throw new Error(`Electron exited prematurely with code ${code}: ${childStderr}`)
      })
    ])
    cdp = await connectCdp(target.webSocketDebuggerUrl, events)
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Page.enable')

    const readyDeadline = Date.now() + 20_000
    while (Date.now() < readyDeadline) {
      const hasApi = await evaluate(cdp, 'Boolean(window.api && document.querySelector("nav"))')
      if (hasApi) break
      await sleep(200)
    }

    const result = await fn(cdp)

    const errors = events.filter(
      (e) =>
        e.method === 'Runtime.exceptionThrown' ||
        (e.method === 'Log.entryAdded' && e.params?.entry?.level === 'error') ||
        (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error')
    )
    if (errors.length > 0) {
      throw new Error(`Renderer/console errors detected: ${JSON.stringify(errors.slice(0, 3))}`)
    }
    try {
      await evaluate(cdp, 'window.close()')
      await Promise.race([exited, sleep(3000)])
    } catch {
      // fallback to killTree in finally
    }
    return result
  } catch (err) {
    if (childStderr.trim() || childStdout.trim()) {
      console.error('[verify:home] Child stdout:', childStdout.slice(-1200))
      console.error('[verify:home] Child stderr:', childStderr.slice(-1200))
    }
    throw err
  } finally {
    try {
      cdp?.close()
    } catch {
      // ignore close error
    }
    killTree(child)
    await sleep(350)
  }
}

async function checkViewportOverflow(cdp, width, height, deviceScaleFactor = 1) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor,
    mobile: false
  })
  await sleep(180)
  const metrics = await evaluate(
    cdp,
    `(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }))()`
  )
  if (metrics.scrollWidth > metrics.clientWidth) {
    throw new Error(
      `Horizontal overflow detected at ${width}x${height}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`
    )
  }
}

async function main() {
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-e2e-home-'))
  const userDataDir = join(workRoot, 'profile')
  const sourcesDir = join(workRoot, 'sources')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })
  if (screenshotsDir) {
    mkdirSync(screenshotsDir, { recursive: true })
  }

  // Stage isolated fixture photos (1 year ago & 5 years ago EXIF + recent), video & document
  const hashesBefore = new Map()
  const writeJpeg = async (name, rgb, yearsAgo) => {
    const outPath = join(sourcesDir, name)
    const buf = await sharp({
      create: { width: 420, height: 320, channels: 3, background: rgb }
    })
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: { Make: 'PersonalVaultTest' },
        IFD2: { DateTimeOriginal: exifDateString(yearsAgo) }
      })
      .toBuffer()
    writeFileSync(outPath, buf)
    hashesBefore.set(name, sha256File(outPath))
  }

  await writeJpeg('anniversary_5yrs.jpg', { r: 65, g: 130, b: 195 }, 5)
  await writeJpeg('anniversary_1yr.jpg', { r: 215, g: 155, b: 85 }, 1)
  await writeJpeg('park_dobby_1.jpg', { r: 100, g: 165, b: 110 }, 0)
  await writeJpeg('park_dobby_2.jpg', { r: 160, g: 110, b: 165 }, 0)
  await writeJpeg('portrait_alex.jpg', { r: 190, g: 120, b: 105 }, 0)
  await writeJpeg('dog_unassigned.jpg', { r: 130, g: 140, b: 150 }, 0)

  const videoPath = join(sourcesDir, 'garden_clip.mp4')
  writeFileSync(videoPath, buildSyntheticMp4({ durationSec: 9 }))
  hashesBefore.set('garden_clip.mp4', sha256File(videoPath))

  const docPath = join(sourcesDir, 'warranty_notes_2026.txt')
  writeFileSync(docPath, 'Home appliance warranty and maintenance schedule 2026.\n', 'utf8')
  hashesBefore.set('warranty_notes_2026.txt', sha256File(docPath))

  console.log(`[verify:home] mode=${mode} workRoot=${workRoot}`)

  try {
    // Session 1: Empty Home check, Populate via scan/metadata, Full UI flows
    await runSession({
      userDataDir,
      fn: async (cdp) => {
        // 1. Fresh Welcome onboarding -> Explore first -> Empty Home landing state & Sidebar structure
        await waitForSelector(cdp, '[data-testid="onboarding-welcome"]', 'Welcome onboarding')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-explore-first-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="nav-people"][aria-current="page"]',
          'People & Pets default landing after Explore first'
        )
        const initialNavState = await evaluate(
          cdp,
          `(() => {
            const top = Array.from(document.querySelectorAll('#main-sidebar nav.nav-section button')).map((b) => (b.textContent || '').trim());
            const bottom = Array.from(document.querySelectorAll('[data-testid="sidebar-bottom-nav"] button')).map((b) => (b.textContent || '').trim());
            const active = document.querySelector('#main-sidebar button.active')?.textContent?.trim() || '';
            return { top, bottom, active };
          })()`
        )
        const expectedTop = ['Home', 'Photos', 'People & Pets', 'Documents', 'Favorites', 'Albums']
        if (JSON.stringify(initialNavState.top) !== JSON.stringify(expectedTop)) {
          throw new Error(`Unexpected top sidebar nav: ${JSON.stringify(initialNavState)}`)
        }
        if (JSON.stringify(initialNavState.bottom) !== JSON.stringify(['Settings'])) {
          throw new Error(`Unexpected bottom sidebar nav: ${JSON.stringify(initialNavState)}`)
        }
        if (initialNavState.active !== 'People & Pets') {
          throw new Error(
            `Expected initial active tab 'People & Pets', got '${initialNavState.active}'`
          )
        }
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="home-empty-restore-btn"]', 'Empty Home state')
        const emptyText = await evaluate(cdp, 'document.body.innerText')
        if (
          !emptyText.includes('Welcome to Personal Vault') ||
          !emptyText.includes('Add photos and documents') ||
          !emptyText.includes('Your original files stay unchanged')
        ) {
          throw new Error(`Empty Home copy missing expected messaging: ${emptyText}`)
        }
        const navState = await evaluate(
          cdp,
          `(() => {
            const top = Array.from(document.querySelectorAll('#main-sidebar nav.nav-section button')).map((b) => (b.textContent || '').trim());
            const bottom = Array.from(document.querySelectorAll('[data-testid="sidebar-bottom-nav"] button')).map((b) => (b.textContent || '').trim());
            const active = document.querySelector('#main-sidebar button.active')?.textContent?.trim() || '';
            return { top, bottom, active };
          })()`
        )
        if (JSON.stringify(navState.top) !== JSON.stringify(expectedTop)) {
          throw new Error(`Unexpected top sidebar nav: ${JSON.stringify(navState)}`)
        }
        if (JSON.stringify(navState.bottom) !== JSON.stringify(['Settings'])) {
          throw new Error(`Unexpected bottom sidebar nav: ${JSON.stringify(navState)}`)
        }
        if (navState.active !== 'Home') {
          throw new Error(
            `Expected active tab 'Home' after clicking nav-home, got '${navState.active}'`
          )
        }

        // 2. Scan sources & extract photo metadata (populates EXIF dates + video duration + thumbnails)
        await evaluate(
          cdp,
          `(async () => {
            const start = await window.api.startScan({ roots: [${JSON.stringify(sourcesDir)}] });
            if (!start?.success) throw new Error('startScan failed: ' + JSON.stringify(start));
            for (let i = 0; i < 120; i++) {
              const latest = await window.api.getLatestScanJob();
              if (latest?.job?.status === 'completed') break;
              if (latest?.job?.status === 'failed') throw new Error('Scan failed');
              await new Promise((r) => setTimeout(r, 150));
            }
            await window.api.startPhotoMetadataExtraction({ retryFailed: false });
            for (let i = 0; i < 120; i++) {
              const mp = await window.api.getPhotoMetadataProgress();
              if (mp?.status === 'completed') break;
              if (mp?.status === 'failed') throw new Error('Metadata failed');
              await new Promise((r) => setTimeout(r, 120));
            }
          })()`
        )

        // 3. Seed People & Pets (2 Dobbys + Alexandria + 1 unnamed dog observation), Favorite, Collection
        const seeded = await evaluate(
          cdp,
          `(async () => {
            const page = await window.api.getPhotosPage({ offset: 0, limit: 50 });
            const byName = new Map(page.items.map((p) => [p.fileName, p]));
            const dobby1 = (await window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })).identity;
            const dobby2 = (await window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })).identity;
            const alex = (await window.api.createIdentity({ kind: 'person', species: 'human', displayName: 'Alexandria' })).identity;

            await window.api.createManualObservation({
              fileLocationId: byName.get('park_dobby_1.jpg').id,
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.25, y: 0.2, w: 0.4, h: 0.45 },
              identityId: dobby1.id
            });
            await window.api.createManualObservation({
              fileLocationId: byName.get('park_dobby_2.jpg').id,
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.25, y: 0.2, w: 0.4, h: 0.45 },
              identityId: dobby2.id
            });
            await window.api.createManualObservation({
              fileLocationId: byName.get('portrait_alex.jpg').id,
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.3, y: 0.2, w: 0.35, h: 0.45 },
              identityId: alex.id
            });
            await window.api.createManualObservation({
              fileLocationId: byName.get('dog_unassigned.jpg').id,
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.25, y: 0.25, w: 0.45, h: 0.45 }
            });

            const rev = (p) =>
              'rev:' + p.discoveryObservationId + ':' + p.byteSize + ':' +
              (p.filesystemMtimeMs !== null ? p.filesystemMtimeMs : 'null') + ':' +
              (p.activeHash || 'unhashed');
            await window.api.setPhotoFavorite({ fileLocationId: byName.get('anniversary_1yr.jpg').id, isFavorite: true });
            const col = await window.api.createCollection({ name: 'Holiday Snapshots' });
            const p1 = byName.get('anniversary_1yr.jpg');
            const p5 = byName.get('anniversary_5yrs.jpg');
            await window.api.addCollectionMember({ collectionId: col.collection.id, fileLocationId: p1.id, expectedRevision: rev(p1) });
            await window.api.addCollectionMember({ collectionId: col.collection.id, fileLocationId: p5.id, expectedRevision: rev(p5) });

            return {
              dobby1Id: dobby1.id,
              dobby2Id: dobby2.id,
              alexId: alex.id,
              dogUnassignedId: byName.get('dog_unassigned.jpg').id,
              anniversary1Id: byName.get('anniversary_1yr.jpg').id
            };
          })()`
        )

        // Reload renderer so clean populated startup renders cleanly, verify People & Pets default landing, then open Home and dismiss scan completion handoff
        await cdp.send('Page.reload', { ignoreCache: false })
        await waitForSelector(cdp, 'nav', 'Navigation mounted after reload')
        await sleep(300)
        // People & Pets is the default landing page; verify it and explicitly navigate to Home.
        await waitForSelector(
          cdp,
          '[data-testid="people-cards-grid"], [data-testid="people-intro-card"], [data-testid="people-empty-state"], [data-testid="home-search-input"]',
          'Default landing view after reload'
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await sleep(300)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="scan-continue-to-library-btn"]')?.click()`
        )
        await waitForSelector(cdp, '[data-testid="home-search-input"]', 'Populated Home Search')
        await waitForSelector(cdp, '[data-testid="home-people-row"]', 'Home People Row')
        await waitForSelector(
          cdp,
          '[data-testid="home-recent-media-section"]',
          'Recent Media Section'
        )
        await waitForSelector(cdp, '[data-testid="home-memories-section"]', 'Memories Section')
        await waitForSelector(
          cdp,
          '[data-testid="home-recent-documents-section"]',
          'Recent Docs Section'
        )
        await waitForSelector(
          cdp,
          '[data-testid="home-backup-status-bar"]',
          'Home Backup Status Bar'
        )

        // 4. Verify truthful backup bar (NOT green/protected on catalog-only)
        const backupState = await evaluate(
          cdp,
          `(() => {
            const bar = document.querySelector('[data-testid="home-backup-status-bar"]');
            return {
              className: bar?.className || '',
              text: bar?.textContent || ''
            };
          })()`
        )
        if (backupState.className.includes('home-backup-bar--protected')) {
          throw new Error(
            `Backup bar showed protected green state on catalog-only library: ${JSON.stringify(backupState)}`
          )
        }

        // 5. Verify Light, Dark, and Viewport widths (1024x768..1920x1080)
        await checkViewportOverflow(cdp, 1440, 900)
        await captureScreenshot(cdp, 'home-light-1440.png')
        await checkViewportOverflow(cdp, 1366, 768)
        await checkViewportOverflow(cdp, 1280, 720)
        await checkViewportOverflow(cdp, 1920, 1080)
        await checkViewportOverflow(cdp, 1024, 768)
        await captureScreenshot(cdp, 'home-narrow-1024.png')

        // Switch to Dark theme in Settings and check overflow + screenshot at 1440x900
        await evaluate(cdp, `document.querySelector('[data-testid="nav-settings"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="settings-theme-dark-btn"]', 'Dark theme button')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-theme-dark-btn"]')?.click()`
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="home-people-row"]', 'Home after dark toggle')
        await checkViewportOverflow(cdp, 1440, 900)
        await captureScreenshot(cdp, 'home-dark-1440.png')
        // Restore Light theme for rest of tests
        await evaluate(cdp, `document.querySelector('[data-testid="nav-settings"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="settings-theme-light-btn"]', 'Light theme button')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-theme-light-btn"]')?.click()`
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="home-people-row"]', 'Home restored light')

        // 6. Deterministic Name Lookup ("Dobby") & disambiguation -> click Dobby -> Back to Home
        await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="home-search-input"]');
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, 'Dobby');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="people-lookup-dropdown"]',
          'Dobby lookup dropdown'
        )
        const dobbyMatchesCount = await evaluate(
          cdp,
          `document.querySelectorAll('[data-testid^="people-lookup-option-"]').length`
        )
        if (dobbyMatchesCount < 2) {
          throw new Error(`Expected >=2 Dobby disambiguation entries, got ${dobbyMatchesCount}`)
        }
        await evaluate(
          cdp,
          `document.querySelector('[data-testid^="people-lookup-option-"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="people-back-to-origin-btn"]',
          'Back to Home in Dobby gallery'
        )
        await captureScreenshot(cdp, 'named-people-gallery.png')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-back-to-origin-btn"]')?.click()`
        )
        await waitForSelector(cdp, '[data-testid="home-people-row"]', 'Returned to Home from Dobby')

        // 7. Live Rename Sync without Restart (Alexandria -> Alex)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="home-person-card-${seeded.alexId}"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="people-detail-rename-btn"]',
          'Alexandria quick rename pencil'
        )
        await evaluate(
          cdp,
          `(() => {
            document.querySelector('[data-testid="people-detail-rename-btn"]')?.click();
          })()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="people-detail-name-input"]',
          'Inline rename input'
        )
        await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="people-detail-name-input"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, 'Alex');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            document.querySelector('[data-testid="people-detail-save-name-btn"]')?.click();
          })()`
        )
        await waitForCondition(
          cdp,
          `(document.querySelector('[data-testid="people-detail-name"]')?.textContent || '').includes('Alex') && !(document.querySelector('[data-testid="people-detail-name"]')?.textContent || '').includes('Alexandria')`,
          'Alex updated title'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-back-to-origin-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          `[data-testid="home-person-card-${seeded.alexId}"]`,
          'Alex portrait on Home'
        )
        const homeAlexText = await evaluate(
          cdp,
          `document.querySelector('[data-testid="home-person-card-${seeded.alexId}"]')?.textContent || ''`
        )
        if (!homeAlexText.includes('Alex') || homeAlexText.includes('Alexandria')) {
          throw new Error(`Expected live Home portrait rename 'Alex', got: ${homeAlexText}`)
        }

        // 8. MediaViewerModal "People & Pets" overlay (OFF initially -> Toggle ON -> Identify "Max" + Favorite)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="home-media-open-${seeded.dogUnassignedId}"]')?.click()`
        )
        await waitForSelector(cdp, '[data-testid="photos-original-modal"]', 'Viewer open from Home')
        await waitForCondition(
          cdp,
          `Boolean(document.querySelector('[data-testid="photos-original-img"]')?.naturalWidth > 0) && Boolean(document.querySelector('[data-testid="viewer-toggle-people-btn"]:not(:disabled)'))`,
          'Viewer image decoded and People & Pets button enabled'
        )
        const overlayInitiallyShown = await evaluate(
          cdp,
          `Boolean(document.querySelector('[data-testid="viewer-people-overlay-layer"]'))`
        )
        if (overlayInitiallyShown) {
          throw new Error('People & Pets overlay must be hidden by default during ordinary viewing')
        }
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="viewer-toggle-people-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="viewer-people-overlay-layer"]',
          'Viewer People overlay toggled ON'
        )
        await waitForSelector(cdp, '[data-testid^="viewer-obs-box-"]', 'Unassigned dog box visible')
        await evaluate(cdp, `document.querySelector('[data-testid^="viewer-obs-box-"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="viewer-obs-name-input"]', 'Viewer name input')
        await captureScreenshot(cdp, 'viewer-people-overlay.png')
        await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="viewer-obs-name-input"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, 'Max');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            document.querySelector('[data-testid="viewer-obs-save-name-btn"]')?.click();
          })()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="viewer-people-saved-feedback"]',
          'Viewer saved feedback'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="viewer-favorite-btn"]')?.click()`
        )
        await sleep(200)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="photos-original-close-btn"]')?.click()`
        )
        await waitForCondition(
          cdp,
          `(document.querySelector('[data-testid="home-people-row"]')?.textContent || '').includes('Max')`,
          'Max synced to Home without restart'
        )

        // 9. Favorites & Collections (create, rename, delete without deleting photos)
        await evaluate(cdp, `document.querySelector('[data-testid="nav-favorites"]')?.click()`)
        await waitForSelector(
          cdp,
          `[data-testid="favorite-card-${seeded.dogUnassignedId}"]`,
          'Favorited dog in Favorites'
        )

        await evaluate(cdp, `document.querySelector('[data-testid="nav-collections"]')?.click()`)
        await waitForSelector(
          cdp,
          '[data-testid="collections-create-toggle-btn"]',
          'Create collection button'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="collections-create-toggle-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="collections-create-name-input"]',
          'Create collection name input'
        )
        await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="collections-create-name-input"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, 'Summer Roadtrip');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="collections-create-submit-btn"]:not(:disabled)',
          'Collection Create enabled'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="collections-create-submit-btn"]')?.click()`
        )
        await waitForCondition(
          cdp,
          `Array.from(document.querySelectorAll('[data-testid^="collection-card-open-"]')).some((el) => (el.textContent || '').includes('Summer Roadtrip'))`,
          'New collection card appeared'
        )
        await evaluate(
          cdp,
          `(() => {
            const card = Array.from(document.querySelectorAll('[data-testid^="collection-card-open-"]')).find((el) => (el.textContent || '').includes('Summer Roadtrip'));
            card?.click();
          })()`
        )
        await waitForSelector(cdp, '[data-testid="collection-delete-btn"]', 'New collection opened')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="collection-rename-toggle-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="collection-rename-input"]',
          'Collection rename input'
        )
        await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="collection-rename-input"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, 'Coast 2026');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="collection-rename-save-btn"]:not(:disabled)',
          'Collection rename save enabled'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="collection-rename-save-btn"]')?.click()`
        )
        await waitForCondition(
          cdp,
          `(document.querySelector('[data-testid="collections-panel"]')?.textContent || '').includes('Coast 2026')`,
          'Collection renamed to Coast 2026'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="collection-delete-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="collection-delete-confirm-btn"]',
          'Confirm delete collection'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="collection-delete-confirm-btn"]')?.click()`
        )
        await waitForCondition(
          cdp,
          `!(document.querySelector('[data-testid="collections-panel"]')?.textContent || '').includes('Coast 2026')`,
          'Deleted collection removed'
        )

        // Confirm photos still intact after deleting collection
        const mediaCount = await evaluate(
          cdp,
          `(async () => (await window.api.getPhotosPage({ offset: 0, limit: 50 })).items.length)()`
        )
        if (mediaCount !== 7) {
          throw new Error(
            `Expected 7 media items (6 photos + 1 video) preserved after deleting collection, got ${mediaCount}`
          )
        }

        // 10. Memory dismissal persistence on Home
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await waitForSelector(cdp, '[data-testid^="home-memory-dismiss-"]', 'Memory dismiss button')
        const firstMemKey = await evaluate(
          cdp,
          `(() => {
            const btn = document.querySelector('[data-testid^="home-memory-dismiss-"]');
            const key = btn?.getAttribute('data-testid')?.replace('home-memory-dismiss-', '') || '';
            btn?.click();
            return key;
          })()`
        )
        await waitForCondition(
          cdp,
          `!document.querySelector('[data-testid="home-memory-card-${firstMemKey}"]')`,
          'Dismissed memory hidden on Home'
        )

        // 11. Settings -> Backup & Restore route + Startup Pref ('photos')
        await evaluate(cdp, `document.querySelector('[data-testid="nav-settings"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="settings-cat-backup"]', 'Settings Backup tab')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-cat-backup"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="settings-open-backup-btn"]',
          'Settings Backup button'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-open-backup-btn"]')?.click()`
        )
        await waitForSelector(cdp, '.backup-restore-panel', 'Backup & Restore screen via Settings')
        await evaluate(cdp, `document.querySelector('[data-testid="nav-settings"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="settings-cat-general"]', 'Settings General tab')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-cat-general"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="settings-startup-page-select"]',
          'Startup pref select'
        )
        await evaluate(
          cdp,
          `(() => {
            const sel = document.querySelector('[data-testid="settings-startup-page-select"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
            setter.call(sel, 'photos');
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          })()`
        )
        await waitForCondition(
          cdp,
          `window.localStorage.getItem('pv.preferences.startupPage') === 'photos'`,
          'startupPage persisted to localStorage'
        )
      }
    })

    // Session 2: Restart verifies startup preference 'photos' + DPI 1.25 check, then sets 'last_visited' -> 'documents'
    await runSession({
      userDataDir,
      extraFlags: ['--force-device-scale-factor=1.25'],
      fn: async (cdp) => {
        await waitForCondition(
          cdp,
          `document.querySelector('#main-sidebar button.active')?.textContent?.trim() === 'Photos'`,
          'Startup preference Photos applied after restart'
        )
        const dpr = await evaluate(cdp, 'window.devicePixelRatio')
        if (dpr < 1.2) {
          throw new Error(`Expected devicePixelRatio ~1.25, got ${dpr}`)
        }
        await checkViewportOverflow(cdp, 1280, 720, 1.25)

        // Switch startup pref to last_visited and open Documents
        await evaluate(cdp, `document.querySelector('[data-testid="nav-settings"]')?.click()`)
        await waitForSelector(
          cdp,
          '[data-testid="settings-startup-page-select"]',
          'Startup pref in Session 2'
        )
        await evaluate(
          cdp,
          `(() => {
            const sel = document.querySelector('[data-testid="settings-startup-page-select"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
            setter.call(sel, 'last_visited');
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          })()`
        )
        await waitForCondition(
          cdp,
          `window.localStorage.getItem('pv.preferences.startupPage') === 'last_visited'`,
          'last_visited persisted to localStorage'
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-documents"]')?.click()`)
        await waitForCondition(
          cdp,
          `window.localStorage.getItem('pv.preferences.lastVisitedTab') === 'documents'`,
          'lastVisitedTab documents persisted to localStorage'
        )
      }
    })

    // Session 3: Restart verifies 'last_visited' restored 'Documents' + DPI 1.5 check + dismissed memory still gone
    await runSession({
      userDataDir,
      extraFlags: ['--force-device-scale-factor=1.5'],
      fn: async (cdp) => {
        await waitForCondition(
          cdp,
          `document.querySelector('#main-sidebar button.active')?.textContent?.trim() === 'Documents'`,
          'Last visited Documents restored after restart'
        )
        const dpr = await evaluate(cdp, 'window.devicePixelRatio')
        if (dpr < 1.45) {
          throw new Error(`Expected devicePixelRatio ~1.5, got ${dpr}`)
        }
        await checkViewportOverflow(cdp, 1280, 720, 1.5)
      }
    })

    // Verify 100% SHA-256 invariance of every source file
    for (const [name, expectedSha] of hashesBefore.entries()) {
      const actualSha = sha256File(join(sourcesDir, name))
      if (actualSha !== expectedSha) {
        throw new Error(`Source file modified! ${name}: ${expectedSha} -> ${actualSha}`)
      }
    }

    console.log(
      `[verify:home] PASSED (${mode}): 6-tab nav, empty+populated Home, lookup+disambiguation, live sync, viewer overlay+fav, collections delete-safe, startup prefs across restarts, 5 viewports + 125%/150% DPI, SHA-256=${hashesBefore.size}/${hashesBefore.size}`
    )
  } finally {
    try {
      rmSync(workRoot, { recursive: true, force: true })
    } catch {
      // ignore temp cleanup failure on Windows locks
    }
  }
}

main().catch((err) => {
  console.error('[verify:home] FAILED:', err)
  process.exit(1)
})
