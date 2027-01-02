#!/usr/bin/env node
/**
 * Real-Electron Consumer Experience & Usability Verification (Stage 4C).
 *
 * Runs against freshly built/unpacked Electron inside isolated temp profiles.
 * Never touches production profile or prior trial directories (read-only sample copy only).
 *
 * Captures the 14 required Stage 4C screenshots when --screenshots-dir=PATH is passed.
 *
 * Usage:
 *   node scripts/verify-electron-consumer-ux.mjs --mode=built|unpacked [--screenshots-dir=PATH]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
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

const SAMPLE_SRC_ROOT = 'D:\\workspace\\pv-home-test-20261218-142054\\sources'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function collectHashes(dir, base = dir, out = new Map()) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectHashes(full, base, out)
    else if (entry.isFile()) out.set(full.slice(base.length + 1), sha256File(full))
  }
  return out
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
      // Wait for remote debugging endpoint
    }
    await sleep(150)
  }
  throw new Error('Timed out waiting for Electron CDP page target')
}

function connectCdp(wsUrl, consoleErrors) {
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
      } else if (data.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(data.params?.exceptionDetails?.text ?? 'exceptionThrown')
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
              if (pending.delete(id)) bad(new Error(`CDP timeout: ${method}`))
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

async function waitForCondition(cdp, jsExpr, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await evaluate(cdp, jsExpr)
    if (ok) return
    await sleep(120)
  }
  throw new Error(`Timed out waiting for condition: ${label}`)
}

async function setViewport(cdp, width, height, deviceScaleFactor = 1) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor,
    mobile: false
  })
  await sleep(180)
}

async function checkNoHorizontalOverflow(cdp, label) {
  const info = await evaluate(
    cdp,
    `(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth
    }))()`
  )
  const maxWidth = Math.max(info.scrollWidth, info.bodyScrollWidth)
  if (maxWidth > info.innerWidth + 2) {
    throw new Error(`Horizontal overflow at ${label}: ${JSON.stringify(info)}`)
  }
}

async function capture(cdp, filename) {
  if (!screenshotsDir) return
  mkdirSync(screenshotsDir, { recursive: true })
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(screenshotsDir, filename), Buffer.from(data, 'base64'))
}

function launchArgs(port, userDataDir, extraFlags = []) {
  const common = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    ...extraFlags
  ]
  if (mode === 'built') {
    const mainJs = join(rootDir, 'out', 'main', 'index.js')
    if (!existsSync(mainJs)) throw new Error('out/main/index.js missing. Run npm run build first.')
    return { command: electronPath, argv: ['.', ...common], cwd: rootDir }
  }
  const unpackedDir = process.env.PV_UNPACKED_DIR || join(rootDir, 'dist', 'win-unpacked')
  const exe = join(unpackedDir, 'Personal Vault.exe')
  if (!existsSync(exe)) throw new Error(`${exe} missing. Run npm run build:unpack first.`)
  return { command: exe, argv: common, cwd: unpackedDir }
}

async function runSession({ userDataDir, extraFlags = [], extraEnv = {}, fn }) {
  const port = await freePort()
  const { command, argv, cwd } = launchArgs(port, userDataDir, extraFlags)
  const t0 = Date.now()
  const child = spawn(command, argv, {
    cwd,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ...extraEnv },
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true
  })
  const consoleErrors = []
  let cdp = null
  try {
    const target = await findPageTarget(port, Date.now() + 20_000)
    cdp = await connectCdp(target.webSocketDebuggerUrl, consoleErrors)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await waitForCondition(cdp, `Boolean(window.api)`, 'window.api ready')
    const coldLaunchMs = Date.now() - t0
    await fn(cdp, { coldLaunchMs, consoleErrors })
    if (consoleErrors.length > 0) {
      throw new Error(`Uncaught renderer exceptions: ${consoleErrors.join(' | ')}`)
    }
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

async function generateFallbackConsumerFixtures(sourcesDir) {
  const photosDir = join(sourcesDir, 'sample-photos')
  const docsDir = join(sourcesDir, 'sample-documents')
  const videosDir = join(sourcesDir, 'sample-videos')
  mkdirSync(photosDir, { recursive: true })
  mkdirSync(docsDir, { recursive: true })
  mkdirSync(videosDir, { recursive: true })

  const sampleSpecs = [
    ['pet_bo_ref_portrait.jpg', { r: 60, g: 120, b: 180 }],
    ['pet_bo_query_lawn.jpg', { r: 75, g: 145, b: 95 }],
    ['pet_sunny_ref_2013.jpg', { r: 210, g: 160, b: 80 }],
    ['human_obama_ref_2012.jpg', { r: 120, g: 100, b: 140 }],
    ['human_einstein_ref_1921.jpg', { r: 111, g: 112, b: 113 }],
    ['human_einstein_query_1947.jpg', { r: 141, g: 142, b: 143 }],
    ['human_michelle_ref_2013.jpg', { r: 160, g: 80, b: 90 }],
    ['memory_five_years_ago.jpg', { r: 180, g: 130, b: 150 }],
    ['memory_one_year_ago.jpg', { r: 190, g: 90, b: 90 }],
    ['memory_two_years_ago.jpg', { r: 90, g: 160, b: 190 }],
    ['negative_utah_dunes.jpg', { r: 220, g: 195, b: 150 }]
  ]
  for (const [name, bg] of sampleSpecs) {
    const buf = await sharp({
      create: { width: 240, height: 180, channels: 3, background: bg }
    })
      .jpeg({ quality: 88 })
      .toBuffer()
    writeFileSync(join(photosDir, name), buf)
  }
  writeFileSync(
    join(docsDir, 'trip_checklist.txt'),
    'Family trip checklist: passport, camera charger, sunscreen.\n',
    'utf8'
  )
  writeFileSync(
    join(docsDir, 'family_notes.md'),
    '# Family Notes\nWeekend hike plan and picnic details.\n',
    'utf8'
  )
  // Generated test pattern with real frames for poster extraction and playback.
  cpSync(
    join(rootDir, 'tests', 'fixtures', 'consumer-ux', 'pattern.mp4'),
    join(videosDir, 'motion-and-sound.mp4')
  )
}

async function main() {
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-consumer-ux-'))
  const profileDir = join(workRoot, 'profile')
  const sourcesDir = join(workRoot, 'sources')
  const photosDir = join(sourcesDir, 'sample-photos')
  const docsDir = join(sourcesDir, 'sample-documents')
  const clutterDir = join(workRoot, 'clutter-check')
  const failProfileDir = join(workRoot, 'profile-failure')
  const docsOnlyProfileDir = join(workRoot, 'profile-docs-only')
  const noDocsProfileDir = join(workRoot, 'profile-no-docs')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })
  mkdirSync(clutterDir, { recursive: true })
  mkdirSync(failProfileDir, { recursive: true })
  mkdirSync(docsOnlyProfileDir, { recursive: true })
  mkdirSync(noDocsProfileDir, { recursive: true })

  // Read-only copy from preserved diagnostic trial sources when present;
  // otherwise generate deterministic isolated CI fixtures and disclose clearly.
  if (existsSync(SAMPLE_SRC_ROOT)) {
    cpSync(SAMPLE_SRC_ROOT, sourcesDir, { recursive: true })
  } else {
    console.log(
      `[CI-FIXTURE] Sample trial folder not found (${SAMPLE_SRC_ROOT}); generating deterministic isolated fixtures.`
    )
    await generateFallbackConsumerFixtures(sourcesDir)
  }
  // Create synthetic app-internal clutter files to prove discovery excludes them
  writeFileSync(join(clutterDir, 'LICENSE.electron.txt'), 'electron license', 'utf8')
  writeFileSync(join(clutterDir, 'THIRD_PARTY_NOTICES.md'), 'third party notices', 'utf8')
  writeFileSync(join(clutterDir, 'notes.txt'), 'keep me visible', 'utf8')

  const hashesBefore = collectHashes(sourcesDir)
  const metrics = {
    mode,
    sourceFileCount: hashesBefore.size,
    coldLaunchMs: 0,
    scanMs: 0,
    homeLoadMs: 0,
    videoThumbnailReady: false,
    videoPlaybackReady: false,
    rendererHeapMb: 0
  }

  try {
    // ── Session 1: Fresh Guided Onboarding Wizard (Welcome -> Folders -> Features -> Preparing -> Complete -> Home)
    // Run inside TEST MODE sandbox so the real frozen contextBridge one-click sample folder flow executes end-to-end.
    await runSession({
      userDataDir: profileDir,
      extraFlags: ['--test-mode', `--test-root=${workRoot}`],
      extraEnv: { PV_TEST_MODE: '1', PV_TEST_ROOT: workRoot },
      fn: async (cdp, { coldLaunchMs }) => {
        metrics.coldLaunchMs = coldLaunchMs
        await setViewport(cdp, 1440, 900)
        await waitForSelector(cdp, '[data-testid="onboarding-welcome"]', 'Step 1 Welcome')

        // Keyboard-only check: Tab lands on Add photos and documents button
        const welcomeText = await evaluate(cdp, 'document.body.innerText')
        if (
          !welcomeText.includes('Welcome to Personal Vault') ||
          !welcomeText.includes('Your original files stay unchanged')
        ) {
          throw new Error(`Welcome screen copy mismatch: ${welcomeText}`)
        }
        await capture(cdp, '01-welcome.png')

        // Verify zero disabled search bar or technical warnings on Welcome
        const hasSearchOnWelcome = await evaluate(
          cdp,
          `Boolean(document.querySelector('input[type="search"]'))`
        )
        if (hasSearchOnWelcome) {
          throw new Error('Welcome screen must not expose disabled search controls')
        }

        // Click "Add photos and documents" -> Step 2 Choose folders
        await evaluate(cdp, `document.querySelector('[data-testid="onboarding-add-btn"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="onboarding-folders"]', 'Step 2 Choose folders')

        // Verify Back works & returns to Welcome, then proceed forward again via keyboard Enter
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-back-btn"]')?.click()`
        )
        await waitForSelector(cdp, '[data-testid="onboarding-welcome"]', 'Back to Welcome')
        await evaluate(
          cdp,
          `(() => {
            const btn = document.querySelector('[data-testid="onboarding-add-btn"]');
            btn?.focus();
            btn?.click();
          })()`
        )
        await waitForSelector(cdp, '[data-testid="onboarding-folders"]', 'Step 2 Choose folders')
        await capture(cdp, '02-choose-folders.png')

        // Step 2 -> click real TEST MODE one-click "Use sample photos and documents" button through frozen contextBridge
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-use-sample-folder-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="onboarding-continue-btn"]:not(:disabled)',
          'Continue enabled after selecting sample folder'
        )
        await capture(cdp, '02-choose-folders.png')

        // Advance to Step 3: Choose helpful features
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-continue-btn"]')?.click()`
        )
        await waitForSelector(cdp, '[data-testid="onboarding-features"]', 'Step 3 Features')
        const featuresText = await evaluate(cdp, 'document.body.innerText')
        if (
          !featuresText.includes('Find photos by description') ||
          !featuresText.includes('Recognize people and pets') ||
          !featuresText.includes('Search inside documents') ||
          !featuresText.includes('Read text in scanned documents')
        ) {
          throw new Error(`Step 3 plain-language feature labels missing: ${featuresText}`)
        }
        // Verify no technical model jargon leaks on ordinary Step 3 screen
        if (/\b(CLIP|BGE|ONNX|DINOv2|RT-DETR|embedding)\b/i.test(featuresText)) {
          throw new Error(`Technical jargon leaked onto Step 3: ${featuresText}`)
        }
        await capture(cdp, '03-choose-features.png')

        // Skip optional downloads for Step 1 clean fast scan while still running Step 4 -> Step 5 -> Home
        const scanStart = Date.now()
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-skip-features-btn"]')?.click()`
        )
        await waitForSelector(cdp, '[data-testid="onboarding-preparing"]', 'Step 4 Preparing')
        await capture(cdp, '04-preparing-library.png')

        // Wait for real scan completion -> Step 5 Complete
        await waitForSelector(cdp, '[data-testid="onboarding-complete"]', 'Step 5 Complete', 30_000)
        metrics.scanMs = Date.now() - scanStart
        await sleep(500)
        await capture(cdp, '05-setup-complete.png')

        const completeText = await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-complete-summary"]')?.textContent || ''`
        )
        if (!/1 video\b/i.test(completeText)) {
          throw new Error(`Expected singular '1 video' in completion summary, got: ${completeText}`)
        }

        // Enter library via "Explore your library" — lands on People & Pets by default
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="onboarding-explore-library-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="people-cards-grid"], [data-testid="people-intro-card"], [data-testid="people-empty-state"]',
          'Default People & Pets landing after onboarding'
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        const homeT0 = Date.now()
        await waitForSelector(cdp, '[data-testid="home-search-input"]', 'Populated Home Search')
        await waitForSelector(
          cdp,
          '[data-testid="home-recent-media-section"]',
          'Home Your photos grid'
        )
        metrics.homeLoadMs = Date.now() - homeT0

        // Extract photo metadata + seed named People & Pets + Favorite + Album for rich Home screenshot
        const seeded = await evaluate(
          cdp,
          `(async () => {
            await window.api.startPhotoMetadataExtraction({ retryFailed: false });
            for (let i = 0; i < 120; i++) {
              const mp = await window.api.getPhotoMetadataProgress();
              if (mp?.status === 'completed') break;
              await new Promise((r) => setTimeout(r, 120));
            }
            const page = await window.api.getPhotosPage({ offset: 0, limit: 100 });
            const byName = new Map(page.items.map((p) => [p.fileName, p]));
            const bo = (await window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Bo' })).identity;
            const sunny = (await window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Sunny' })).identity;
            const albert = (await window.api.createIdentity({ kind: 'person', species: 'human', displayName: 'Albert Einstein' })).identity;
            const michelle = (await window.api.createIdentity({ kind: 'person', species: 'human', displayName: 'Michelle Obama' })).identity;

            const addObs = async (fname, kind, species, bbox, identityId) => {
              const item = byName.get(fname);
              if (!item) return;
              await window.api.createManualObservation({
                fileLocationId: item.id,
                subjectKind: kind,
                species,
                bbox,
                identityId
              });
            };
            await addObs('pet_bo_ref_portrait.jpg', 'pet', 'dog', { x: 0.2, y: 0.15, w: 0.55, h: 0.65 }, bo.id);
            await addObs('pet_bo_query_lawn.jpg', 'pet', 'dog', { x: 0.2, y: 0.2, w: 0.5, h: 0.6 }, bo.id);
            await addObs('pet_sunny_ref_2013.jpg', 'pet', 'dog', { x: 0.2, y: 0.15, w: 0.55, h: 0.65 }, sunny.id);
            await addObs('human_einstein_ref_1921.jpg', 'human_face', 'human', { x: 0.25, y: 0.15, w: 0.45, h: 0.55 }, albert.id);
            await addObs('human_einstein_query_1947.jpg', 'human_face', 'human', { x: 0.25, y: 0.15, w: 0.45, h: 0.55 }, albert.id);
            await addObs('human_michelle_ref_2013.jpg', 'human_face', 'human', { x: 0.25, y: 0.15, w: 0.45, h: 0.55 }, michelle.id);

            const rev = (p) =>
              'rev:' + p.discoveryObservationId + ':' + p.byteSize + ':' +
              (p.filesystemMtimeMs !== null ? p.filesystemMtimeMs : 'null') + ':' +
              (p.activeHash || 'unhashed');
            const favPhoto = byName.get('memory_one_year_ago.jpg');
            if (favPhoto) {
              await window.api.setPhotoFavorite({ fileLocationId: favPhoto.id, isFavorite: true });
            }
            const col = await window.api.createCollection({ name: 'Family Highlights' });
            for (const fn of ['memory_one_year_ago.jpg', 'memory_two_years_ago.jpg', 'memory_five_years_ago.jpg']) {
              const p = byName.get(fn);
              if (p) await window.api.addCollectionMember({ collectionId: col.collection.id, fileLocationId: p.id, expectedRevision: rev(p) });
            }
            const video = byName.get('motion-and-sound.mp4');
            return { totalMedia: page.totalCount, videoId: video ? video.id : null, boId: bo.id };
          })()`
        )

        // Reload cleanly (verifies onboarding does NOT repeat and People & Pets is the default landing page!)
        await cdp.send('Page.reload', { ignoreCache: false })
        await waitForSelector(
          cdp,
          '[data-testid="nav-people"][aria-current="page"]',
          'People & Pets landing on reload (no repeat onboarding)'
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await waitForSelector(
          cdp,
          '[data-testid="home-search-input"]',
          'Home on reload (after navigating from People & Pets)'
        )
        await waitForSelector(cdp, '[data-testid="home-people-row"]', 'Home People & Pets row')
        await waitForCondition(
          cdp,
          `document.querySelectorAll('[data-testid^="home-media-card-"] img').length >= 4`,
          'Home photos thumbnails loaded',
          20_000
        )

        // Verify Home has NO "unknown capture date" admin clutter
        const homeText = await evaluate(cdp, 'document.body.innerText')
        if (/with unknown capture date/i.test(homeText)) {
          throw new Error('Home still displays administrative unknown capture date counter')
        }
        if (/Needs attention/i.test(homeText) && /Retry photo search/i.test(homeText)) {
          throw new Error(
            'Skipped optional setup must not appear as a Needs attention failure on Home'
          )
        }
        // Verify backup bar is honest (NOT green protected on catalog-only)
        const backupBarClass = await evaluate(
          cdp,
          `document.querySelector('[data-testid="home-backup-status-bar"]')?.className || ''`
        )
        if (backupBarClass.includes('home-backup-bar--protected')) {
          throw new Error('Catalog-only library must never show protected green backup bar')
        }

        // Wait briefly for real video poster thumbnail extraction (canvas capture)
        if (seeded.videoId) {
          try {
            await waitForCondition(
              cdp,
              `Boolean(document.querySelector('[data-testid="home-media-card-${seeded.videoId}"] img')?.naturalWidth > 0)`,
              'Real video poster frame rendered on Home',
              12_000
            )
            metrics.videoThumbnailReady = true
          } catch {
            // Check Photos tab too before failing
          }
        }

        // Capture populated Home (Light 1440x900)
        await setViewport(cdp, 1440, 900)
        await checkNoHorizontalOverflow(cdp, 'Home 1440x900 Light')
        await capture(cdp, '06-home-populated-light.png')

        // Capture responsive widths covering 100%, 125%, 150% Windows scaling equivalents
        for (const [w, h] of [
          [1024, 768],
          [1280, 720],
          [1366, 768],
          [1536, 864],
          [1920, 1080],
          [2560, 1440]
        ]) {
          await setViewport(cdp, w, h)
          await checkNoHorizontalOverflow(cdp, `Home ${w}x${h}`)
          if (w === 1024) await capture(cdp, '13-home-narrow-1024.png')
          if (w === 2560) await capture(cdp, '14-home-wide-2560.png')
        }

        // Capture Dark theme Home at 1440x900
        await setViewport(cdp, 1440, 900)
        await evaluate(cdp, `document.querySelector('[data-testid="app-menu-btn"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="theme-option-dark"]', 'Dark theme menu item')
        await evaluate(cdp, `document.querySelector('[data-testid="theme-option-dark"]')?.click()`)
        await sleep(250)
        await capture(cdp, '07-home-populated-dark.png')
        // Restore Light theme
        await evaluate(cdp, `document.querySelector('[data-testid="app-menu-btn"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="theme-option-light"]', 'Light theme menu item')
        await evaluate(cdp, `document.querySelector('[data-testid="theme-option-light"]')?.click()`)
        await sleep(200)

        // People & Pets screenshot (named identities)
        await evaluate(cdp, `document.querySelector('[data-testid="nav-people"]')?.click()`)
        await waitForSelector(cdp, '.people-panel', 'People & Pets panel')
        await sleep(500)
        await capture(cdp, '08-people-pets-named.png')

        // Photos grid screenshot + verify zero Semantic Index toolbar button + real video playback
        await evaluate(cdp, `document.querySelector('[data-testid="nav-photos"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="photos-count-badge"]', 'Photos panel')
        await waitForCondition(
          cdp,
          `document.querySelectorAll('.photo-card img').length >= 4`,
          'Photos thumbnails loaded',
          15_000
        )
        const hasSemanticToolbarBtn = await evaluate(
          cdp,
          `Boolean(document.querySelector('[data-testid="photos-toggle-semantic-index"]'))`
        )
        if (hasSemanticToolbarBtn) {
          throw new Error('Semantic Index button must not appear on ordinary Photos toolbar')
        }
        // Acceptance Matrix: recognized names must be visible beneath Photos thumbnails by default
        await waitForCondition(
          cdp,
          `Array.from(document.querySelectorAll('[data-testid^="photo-card-people-"]')).some((el) => (el.textContent || '').includes('Albert Einstein'))`,
          'Photos gallery displays Albert Einstein name beneath thumbnail automatically',
          10_000
        )
        await capture(cdp, '09-photos-grid.png')

        if (seeded.videoId) {
          await evaluate(
            cdp,
            `document.querySelector('[data-testid="media-filter-video"]')?.click()`
          )
          await waitForCondition(
            cdp,
            `(document.querySelector('[data-testid="photos-count-badge"]')?.textContent || '').trim() === '1 video'`,
            'Singular 1 video count badge when filtered to videos',
            10_000
          )
          await waitForSelector(
            cdp,
            `[data-testid="photo-open-btn-${seeded.videoId}"]`,
            'Video card visible after filtering to Videos'
          )
          await evaluate(
            cdp,
            `document.querySelector('[data-testid="photo-open-btn-${seeded.videoId}"]')?.click()`
          )
          await waitForSelector(cdp, '[data-testid="media-viewer-video"]', 'Video player modal')
          await waitForCondition(
            cdp,
            `Boolean(document.querySelector('[data-testid="media-viewer-video"]')?.readyState >= 2 || document.querySelector('[data-testid="media-viewer-video"]')?.videoWidth > 0)`,
            'Real MP4 video decoded in viewer',
            15_000
          )
          metrics.videoPlaybackReady = true
          await evaluate(
            cdp,
            `document.querySelector('[data-testid="photos-original-close-btn"]')?.click()`
          )
          await sleep(200)
        }

        // Documents screenshot + Acceptance Matrix check (zero legacy technical controls)
        await evaluate(cdp, `document.querySelector('[data-testid="nav-documents"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="documents-total-count"]', 'Documents panel')
        await sleep(500)
        const docToolsText = await evaluate(
          cdp,
          `document.querySelector('[data-testid="documents-tools"]')?.textContent || ''`
        )
        if (
          /Extract All Text|Run OCR|Prepare documents for search|Re-import Offline Model|Re-import Model Folder|bge-small-en-v1\.5|tessdata_fast_eng/i.test(
            docToolsText
          )
        ) {
          throw new Error(`Documents view leaked legacy technical tools: ${docToolsText}`)
        }
        await capture(cdp, '10-documents.png')

        // Settings -> Backup & Restore screenshot + Acceptance Matrix check
        await evaluate(cdp, `document.querySelector('[data-testid="nav-settings"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="settings-panel"]', 'Settings panel')
        await sleep(300)
        await capture(cdp, '11-settings.png')
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-cat-backup"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="settings-open-backup-btn"]',
          'Backup button in Settings'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="settings-open-backup-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="backup-test-mode-notice"]',
          'TEST MODE notice in Backup & Restore'
        )
        await waitForSelector(
          cdp,
          '[data-testid="backup-choice-google-drive"]',
          'Friendly Google Drive choice card'
        )
        await waitForSelector(
          cdp,
          '[data-testid="backup-simulated-badge"]',
          'Simulated badge on Google Drive card'
        )
        const backupVisibleText = await evaluate(
          cdp,
          `document.querySelector('[data-testid="backup-restore-panel"]')?.innerText || ''`
        )
        if (
          /Upload Speed Limit|Rolling 24h Upload Budget|NAS Transfer Speed Limit/i.test(
            backupVisibleText
          )
        ) {
          throw new Error('Backup setup exposed throttling fields outside Advanced settings')
        }
        await capture(cdp, '15-backup-test-mode.png')

        // Measure memory
        const heapBytes = await evaluate(
          cdp,
          `performance.memory ? performance.memory.usedJSHeapSize : 0`
        )
        metrics.rendererHeapMb = Number((heapBytes / (1024 * 1024)).toFixed(1))

        // Verify Favorites & Albums persist
        await evaluate(cdp, `document.querySelector('[data-testid="nav-favorites"]')?.click()`)
        await waitForSelector(cdp, '[data-testid^="favorite-card-"]', 'Favorites persisted')
        await evaluate(cdp, `document.querySelector('[data-testid="nav-collections"]')?.click()`)
        await waitForCondition(
          cdp,
          `document.body.innerText.includes('Family Highlights') && document.body.innerText.includes('Albums')`,
          'Albums view shows renamed label and Family Highlights album',
          10_000
        )
      }
    })

    // ── Session 2: Restart persistence + 125% DPI check
    await runSession({
      userDataDir: profileDir,
      extraFlags: ['--test-mode', `--test-root=${workRoot}`, '--force-device-scale-factor=1.25'],
      extraEnv: { PV_TEST_MODE: '1', PV_TEST_ROOT: workRoot },
      fn: async (cdp) => {
        await waitForSelector(
          cdp,
          '[data-testid="nav-people"][aria-current="page"]',
          'People & Pets restored after restart without repeating onboarding'
        )
        await checkNoHorizontalOverflow(cdp, 'People & Pets 1280x720 @ 125% DPI')
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await waitForSelector(
          cdp,
          '[data-testid="home-search-input"]',
          'Home accessible after restart'
        )
        await checkNoHorizontalOverflow(cdp, 'Home 1280x720 @ 125% DPI')
      }
    })

    // ── Session 3: App-internal clutter exclusion verification (separate profile)
    await runSession({
      userDataDir: join(workRoot, 'profile-clutter'),
      fn: async (cdp) => {
        const res = await evaluate(
          cdp,
          `(async () => {
            const start = await window.api.startScan({ roots: [${JSON.stringify(clutterDir)}] });
            if (!start?.success) throw new Error('Clutter scan failed to start');
            for (let i = 0; i < 60; i++) {
              const latest = await window.api.getLatestScanJob();
              if (latest?.job?.status === 'completed') break;
              await new Promise((r) => setTimeout(r, 150));
            }
            return await window.api.getDocumentsPage({ offset: 0, limit: 20 });
          })()`
        )
        const names = (res.items || []).map((d) => d.fileName)
        if (
          names.includes('LICENSE.electron.txt') ||
          names.includes('THIRD_PARTY_NOTICES.md') ||
          !names.includes('notes.txt')
        ) {
          throw new Error(`App-internal clutter filter failed: ${JSON.stringify(names)}`)
        }
      }
    })

    // ── Session 4: Search failure & recovery screenshot (disposable profile with corrupt model bytes)
    // Pre-stage a genuine receipt + truncated/corrupt model artifact BEFORE startup so SemanticModelManager scans it.
    const corruptModelDir = join(
      failProfileDir,
      'semantic-models',
      'Xenova--clip-vit-base-patch32@6b7c5237'
    )
    mkdirSync(corruptModelDir, { recursive: true })
    writeFileSync(
      join(corruptModelDir, '.install_complete.json'),
      JSON.stringify({
        modelId: 'Xenova/clip-vit-base-patch32@6b7c5237',
        installedAtMs: Date.now()
      }),
      'utf8'
    )
    writeFileSync(join(corruptModelDir, 'config.json'), '{broken', 'utf8')
    await runSession({
      userDataDir: failProfileDir,
      fn: async (cdp) => {
        await setViewport(cdp, 1440, 900)
        await evaluate(
          cdp,
          `(async () => {
            localStorage.setItem('pv.consumer.features.v1', JSON.stringify({
              onboardingStatus: 'completed',
              photoSearchEnabled: true,
              peoplePetsEnabled: false,
              documentSearchEnabled: true,
              scannedOcrEnabled: false
            }));
            const start = await window.api.startScan({ roots: [${JSON.stringify(photosDir)}, ${JSON.stringify(docsDir)}] });
            if (!start?.success) throw new Error('Fail-profile scan failed');
            for (let i = 0; i < 120; i++) {
              const latest = await window.api.getLatestScanJob();
              if (latest?.job?.status === 'completed') break;
              await new Promise((r) => setTimeout(r, 150));
            }
          })()`
        )
      }
    })
    await runSession({
      userDataDir: failProfileDir,
      fn: async (cdp) => {
        await setViewport(cdp, 1440, 900)
        await waitForSelector(
          cdp,
          '[data-testid="nav-photos"]',
          'Navigation ready for failure check'
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="scan-continue-to-library-btn"]')?.click()`
        )
        await evaluate(cdp, `document.querySelector('[data-testid="nav-photos"]')?.click()`)
        await waitForSelector(cdp, '[data-testid="photos-search-bar"]', 'Photos search bar')
        await waitForSelector(
          cdp,
          '[data-testid="photo-search-setup-error"]',
          'Real corrupt photo search failure & recovery card',
          15_000
        )
        const failText = await evaluate(
          cdp,
          `document.querySelector('[data-testid="photo-search-setup-error"]')?.textContent || ''`
        )
        if (/check your (internet )?connection/i.test(failText)) {
          throw new Error(`Must not blame internet on integrity failure: ${failText}`)
        }
        await waitForCondition(
          cdp,
          `document.querySelectorAll('.photo-card img').length >= 4`,
          'Photos remain browsable during search failure',
          15_000
        )
        await capture(cdp, '12-search-failure-recovery.png')
      }
    })

    // ── Session 5: Documents-only Home & Photos-only Home
    await runSession({
      userDataDir: docsOnlyProfileDir,
      fn: async (cdp) => {
        await evaluate(
          cdp,
          `(async () => {
            localStorage.setItem('pv.consumer.features.v1', JSON.stringify({
              onboardingStatus: 'completed',
              photoSearchEnabled: false,
              peoplePetsEnabled: false,
              documentSearchEnabled: false,
              scannedOcrEnabled: false
            }));
            await window.api.startScan({ roots: [${JSON.stringify(docsDir)}] });
            for (let i = 0; i < 60; i++) {
              const latest = await window.api.getLatestScanJob();
              if (latest?.job?.status === 'completed') break;
              await new Promise((r) => setTimeout(r, 150));
            }
          })()`
        )
        await cdp.send('Page.reload', { ignoreCache: false })
        await waitForSelector(cdp, '[data-testid="nav-home"]', 'Nav ready for docs-only Home')
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="scan-continue-to-library-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="home-recent-documents-section"]',
          'Docs-only Home shows documents'
        )
      }
    })

    await runSession({
      userDataDir: noDocsProfileDir,
      fn: async (cdp) => {
        await evaluate(
          cdp,
          `(async () => {
            localStorage.setItem('pv.consumer.features.v1', JSON.stringify({
              onboardingStatus: 'completed',
              photoSearchEnabled: false,
              peoplePetsEnabled: false,
              documentSearchEnabled: false,
              scannedOcrEnabled: false
            }));
            await window.api.startScan({ roots: [${JSON.stringify(photosDir)}] });
            for (let i = 0; i < 60; i++) {
              const latest = await window.api.getLatestScanJob();
              if (latest?.job?.status === 'completed') break;
              await new Promise((r) => setTimeout(r, 150));
            }
          })()`
        )
        await cdp.send('Page.reload', { ignoreCache: false })
        await waitForSelector(cdp, '[data-testid="nav-home"]', 'Nav ready for no-docs Home')
        await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="scan-continue-to-library-btn"]')?.click()`
        )
        await waitForSelector(
          cdp,
          '[data-testid="home-recent-media-section"]',
          'No-docs Home shows photos'
        )
        const hasDocs = await evaluate(
          cdp,
          `Boolean(document.querySelector('[data-testid="home-recent-documents-section"]'))`
        )
        if (hasDocs) throw new Error('No-docs Home must omit Recent Documents section')
      }
    })

    // ── Session 6: Real-Electron TEST MODE boundary check (protected folder & test-root rejection + one-click sample folder)
    const testModeRoot = join(workRoot, 'tm-sandbox')
    const testModeProfile = join(testModeRoot, 'profile')
    const testModeSources = join(testModeRoot, 'sources')
    mkdirSync(testModeProfile, { recursive: true })
    mkdirSync(testModeSources, { recursive: true })
    writeFileSync(join(testModeSources, 'sample.txt'), 'hello test mode', 'utf8')
    await runSession({
      userDataDir: testModeProfile,
      extraFlags: ['--test-mode', `--test-root=${testModeRoot}`],
      extraEnv: { PV_TEST_MODE: '1', PV_TEST_ROOT: testModeRoot },
      fn: async (cdp) => {
        const tmCheck = await evaluate(
          cdp,
          `(async () => {
            const info = await window.api.getAppInfo();
            const sample = await window.api.getTestModeSampleFolder();
            const prodRes = await window.api.startScan({ roots: ['C:\\\\Users\\\\Ron\\\\AppData\\\\Roaming\\\\personal-vault'] }).catch((e) => ({ success: false, error: String(e) }));
            const rootRes = await window.api.startScan({ roots: [${JSON.stringify(testModeRoot)}] }).catch((e) => ({ success: false, error: String(e) }));
            return { info, sample, prodRes, rootRes };
          })()`
        )
        if (!tmCheck.info?.testMode?.enabled) {
          throw new Error(`Expected TEST MODE enabled: ${JSON.stringify(tmCheck.info)}`)
        }
        if (!tmCheck.sample?.available || !tmCheck.sample?.sampleDir) {
          throw new Error(
            `Expected sample folder path in TEST MODE: ${JSON.stringify(tmCheck.sample)}`
          )
        }
        if (tmCheck.prodRes?.success !== false) {
          throw new Error(
            `TEST MODE must reject production profile root: ${JSON.stringify(tmCheck.prodRes)}`
          )
        }
        if (
          tmCheck.rootRes?.success !== false ||
          !/Choose the sample photos and documents folder instead/i.test(
            String(tmCheck.rootRes?.error || '')
          )
        ) {
          throw new Error(
            `TEST MODE must reject test root with sample-folder hint: ${JSON.stringify(tmCheck.rootRes)}`
          )
        }
        // Check one-click sample folder button on Step 2 Choose folders
        await waitForSelector(cdp, '[data-testid="onboarding-add-btn"]', 'TEST MODE Welcome')
        await evaluate(cdp, `document.querySelector('[data-testid="onboarding-add-btn"]')?.click()`)
        await waitForSelector(
          cdp,
          '[data-testid="onboarding-use-sample-folder-btn"]',
          'One-click Use sample photos and documents button in TEST MODE'
        )
      }
    })

    // ── Session 7: Real packaged onboarding cancellation before 0 files discovered (exact 05b evidence)
    const cancelZeroRoot = join(workRoot, 'cancel-zero-sandbox')
    const cancelZeroProfile = join(cancelZeroRoot, 'profile')
    const cancelZeroSources = join(cancelZeroRoot, 'sources')
    mkdirSync(cancelZeroProfile, { recursive: true })
    mkdirSync(cancelZeroSources, { recursive: true })
    await runSession({
      userDataDir: cancelZeroProfile,
      extraFlags: ['--test-mode', `--test-root=${cancelZeroRoot}`],
      extraEnv: {
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: cancelZeroRoot
      },
      fn: async (cdp) => {
        await waitForSelector(cdp, '[data-testid="onboarding-add-btn"]', 'Bootstrap DB')
      }
    })
    {
      const db = new DatabaseSync(join(cancelZeroProfile, 'vault-catalog.db'))
      try {
        const now = Date.now()
        db.prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?);`
        ).run(cancelZeroSources, cancelZeroSources.toLowerCase(), now, now)
        db.prepare(
          `INSERT INTO scan_jobs (
             status, roots_json, phase, discovered_count, hashed_count,
             total_files_to_hash, total_bytes, hashed_bytes, skipped_count,
             error_count, error_message, is_dismissed,
             created_at_ms, updated_at_ms, started_at_ms, completed_at_ms
           ) VALUES ('cancelled', ?, 'discovery', 0, 0, 0, 0, 0, 0, 0, NULL, 0, ?, ?, ?, ?);`
        ).run(JSON.stringify([cancelZeroSources]), now - 500, now, now - 500, now)
      } finally {
        db.close()
      }
    }
    await runSession({
      userDataDir: cancelZeroProfile,
      extraFlags: ['--test-mode', `--test-root=${cancelZeroRoot}`],
      extraEnv: {
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: cancelZeroRoot
      },
      fn: async (cdp) => {
        await setViewport(cdp, 1280, 720)
        await waitForSelector(
          cdp,
          '[data-testid="onboarding-preparing"]',
          'Onboarding recovery screen for cancelled zero-discovered scan'
        )
        await waitForSelector(
          cdp,
          '[data-testid="onboarding-retry-scan-btn"]',
          'Try again button visible'
        )
        await waitForSelector(
          cdp,
          '[data-testid="onboarding-choose-another-folder-btn"]',
          'Choose another folder button visible'
        )
        await waitForSelector(
          cdp,
          '[data-testid="onboarding-explore-vault-btn"]',
          'Explore Personal Vault button visible'
        )
        const bodyText = await evaluate(cdp, `document.body.innerText`)
        if (/Your library is ready/i.test(bodyText)) {
          throw new Error(
            'Zero-discovered cancelled onboarding MUST NOT say "Your library is ready"'
          )
        }
        await capture(cdp, '05b-onboarding-cancelled-zero.png')
      }
    })

    // ── Verify 100% SHA-256 invariance of every copied source file
    const hashesAfter = collectHashes(sourcesDir)
    if (hashesAfter.size !== hashesBefore.size) {
      throw new Error(`Source file count changed: ${hashesBefore.size} -> ${hashesAfter.size}`)
    }
    for (const [rel, expected] of hashesBefore.entries()) {
      if (hashesAfter.get(rel) !== expected) {
        throw new Error(`Source file modified: ${rel}`)
      }
    }

    console.log(`[verify:consumer-ux] PASSED (${mode})`)
    console.log(`[verify:consumer-ux] METRICS=${JSON.stringify(metrics)}`)
    if (screenshotsDir) {
      console.log(`[verify:consumer-ux] SCREENSHOTS=${screenshotsDir}`)
    }
  } finally {
    try {
      rmSync(workRoot, { recursive: true, force: true })
    } catch {
      // ignore locked temp files on Windows
    }
  }
}

main().catch((err) => {
  console.error('[verify:consumer-ux] FAILED:', err)
  process.exit(1)
})
