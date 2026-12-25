#!/usr/bin/env node
/**
 * Real-Electron People & Pets (Stages 2–4) E2E Verification Script.
 *
 * Exercises inside an isolated disposable userDataDir & temp source root:
 *  1. Initial People & Pets onboarding ("Find people and pets in your photos" + "Get started").
 *  2. Scan of isolated public-domain sample photographs (zero source modification).
 *  3. Explicit opt-in "Get started" button click -> checksum-verified model download from loopback mirror
 *     -> automatic human face (YuNet+SFace) & pet (RT-DETR+DINOv2) detection & embedding.
 *  4. Multi-subject observations in single photos (multi-person family, two dogs together, human + pet).
 *  5. Confirmation, persistent rejection, merge, undo, and CPU manual-species (rabbit) box embedding.
 *  6. Restart persistence check on the same disposable profile + 100% SHA-256 source invariance.
 *
 * Usage: node scripts/verify-electron-people-pets.mjs --mode=built|unpacked
 */
import { DatabaseSync } from 'node:sqlite'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import sharp from 'sharp'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')
const mode = process.argv.includes('--mode=built') ? 'built' : 'unpacked'
const screenshotsArg = process.argv.find((a) => a.startsWith('--screenshots-dir='))
const screenshotsDir = screenshotsArg ? screenshotsArg.slice('--screenshots-dir='.length) : null
const evalCacheRoot =
  process.env.PV_PETS_EVAL_CACHE_DIR || 'D:\\workspace\\pv-people-pets-eval-cache'

const MODEL_ROUTE_FILES = [
  {
    urlSuffix:
      '/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx',
    cacheRelPath: 'opencv--face_detection_yunet@3cc26e7f/face_detection_yunet_2023mar.onnx'
  },
  {
    urlSuffix:
      '/opencv/face_recognition_sface/resolve/3d7082438a6e4551e840c9b2bb60b71e8da4b524/face_recognition_sface_2021dec.onnx',
    cacheRelPath: 'opencv--face_recognition_sface@3d708243/face_recognition_sface_2021dec.onnx'
  },
  {
    urlSuffix:
      '/onnx-community/rtdetr_r50vd/resolve/b5266597ef253407995497df94da34f244bbec05/onnx/model_quantized.onnx',
    cacheRelPath: 'onnx-community--rtdetr_r50vd@b5266597/onnx/model_quantized.onnx'
  },
  {
    urlSuffix:
      '/onnx-community/dinov2-small-ONNX/resolve/08c606e3123472a388efa59181b677d428f69bbd/onnx/model.onnx',
    cacheRelPath: 'onnx-community--dinov2-small-ONNX@08c606e3/onnx/model.onnx'
  }
]

const SAMPLE_FILES = [
  'human_einstein_ref_1921.jpg',
  'human_einstein_query_1947.jpg',
  'human_obama_ref_2012.jpg',
  'human_obama_query_2009.jpg',
  'human_obama_family_2011.jpg',
  'edge_exif_orientation6.jpg',
  'pet_bo_ref_portrait.jpg',
  'pet_bo_query_lawn.jpg',
  'pet_bo_query_family.jpg',
  'pet_sunny_ref_2013.jpg',
  'pet_golden_two_dogs_unknown.jpg',
  'pet_socks_cat_ref.jpg',
  'pet_socks_cat_query.jpg',
  'negative_utah_dunes.jpg'
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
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
    await sleep(250)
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

async function captureScreenshot(cdp, filePath) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(filePath, Buffer.from(data, 'base64'))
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

function launchArgsForMode(port, userDataDir) {
  const common = [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`]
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

async function startModelServer() {
  const modelsDir = join(evalCacheRoot, 'models')
  for (const r of MODEL_ROUTE_FILES) {
    const p = join(modelsDir, r.cacheRelPath)
    if (!existsSync(p)) {
      throw new Error(`Cached model file missing for E2E mirror: ${p}`)
    }
  }
  const server = createHttpServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0]
    const match = MODEL_ROUTE_FILES.find((m) => pathname === m.urlSuffix)
    if (!match) {
      res.statusCode = 404
      res.end('Not found')
      return
    }
    const fileBuf = readFileSync(join(modelsDir, match.cacheRelPath))
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Length', String(fileBuf.length))
    res.end(fileBuf)
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', () => ok()))
  const addr = server.address()
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` }
}

async function runSession({ userDataDir, envExtra, fn }) {
  const port = await freePort()
  const { command, argv, cwd } = launchArgsForMode(port, userDataDir)
  const events = []
  let childStdout = ''
  let childStderr = ''
  const child = spawn(command, argv, {
    cwd,
    env: { ...process.env, ...envExtra },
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
    if (screenshotsDir) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 860,
        deviceScaleFactor: 1,
        mobile: false
      })
    }

    const readyDeadline = Date.now() + 20_000
    while (Date.now() < readyDeadline) {
      const hasApi = await evaluate(cdp, 'Boolean(window.api && document.querySelector("nav"))')
      if (hasApi) break
      await sleep(250)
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
    return result
  } catch (err) {
    if (childStderr.trim() || childStdout.trim()) {
      console.error('[verify:people-pets] Child stdout:', childStdout.slice(-1200))
      console.error('[verify:people-pets] Child stderr:', childStderr.slice(-1200))
    }
    const logPath = join(userDataDir, 'startup.log')
    if (existsSync(logPath)) {
      console.error(
        '[verify:people-pets] startup.log tail:',
        readFileSync(logPath, 'utf8').slice(-2000)
      )
    }
    throw err
  } finally {
    try {
      cdp?.close()
    } catch {
      // ignore close error
    }
    killTree(child)
    await sleep(400)
  }
}

async function main() {
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-e2e-people-pets-'))
  const userDataDir = join(workRoot, 'profile')
  const sourcesDir = join(workRoot, 'sources')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })

  const datasetDir = join(evalCacheRoot, 'dataset')
  const hashesBefore = new Map()
  for (const name of SAMPLE_FILES) {
    const src = join(datasetDir, name)
    if (!existsSync(src)) {
      throw new Error(`Missing dataset fixture: ${src}`)
    }
    const dst = join(sourcesDir, name)
    copyFileSync(src, dst)
    hashesBefore.set(name, sha256File(dst))
  }

  // Build an isolated mixed human + pet composite so both detectors are verified in one photo
  const mixedName = 'mixed_human_and_dog.jpg'
  const einsteinBuf = await sharp(join(datasetDir, 'human_einstein_ref_1921.jpg'))
    .resize(500, 600, { fit: 'cover' })
    .toBuffer()
  const boBuf = await sharp(join(datasetDir, 'pet_bo_ref_portrait.jpg'))
    .resize(500, 600, { fit: 'cover' })
    .toBuffer()
  await sharp({
    create: { width: 1080, height: 640, channels: 3, background: { r: 235, g: 235, b: 235 } }
  })
    .composite([
      { input: einsteinBuf, left: 20, top: 20 },
      { input: boBuf, left: 560, top: 20 }
    ])
    .jpeg()
    .toFile(join(sourcesDir, mixedName))
  hashesBefore.set(mixedName, sha256File(join(sourcesDir, mixedName)))
  const expectedPhotoCount = SAMPLE_FILES.length + 1

  if (screenshotsDir) {
    mkdirSync(screenshotsDir, { recursive: true })
  }
  const { server, baseUrl } = await startModelServer()
  try {
    console.log(`[verify:people-pets] mode=${mode} tempRoot=${workRoot}`)

    const pass1 = await runSession({
      userDataDir,
      envExtra: {
        PV_ALLOW_LOOPBACK_MODEL_URL: '1',
        PV_PEOPLE_MODEL_BASE_URL: baseUrl
      },
      fn: async (cdp) => {
        // 1. Scan isolated sample photos
        const scanStart = await evaluate(
          cdp,
          `window.api.startScan(${JSON.stringify({ roots: [sourcesDir] })})`
        )
        if (!scanStart?.success) throw new Error(`startScan failed: ${JSON.stringify(scanStart)}`)

        const jobId = scanStart.job?.jobId
        const scanDeadline = Date.now() + 45_000
        let scanDone = false
        while (Date.now() < scanDeadline) {
          const latest = await evaluate(cdp, 'window.api.getLatestScanJob()')
          if (latest?.job?.jobId === jobId && latest.job.status === 'completed') {
            scanDone = true
            break
          }
          await sleep(250)
        }
        if (!scanDone) throw new Error('Timed out waiting for scan completion')

        const photos = await evaluate(
          cdp,
          'window.api.getPhotosPage({ offset: 0, limit: 50 }).then(r => r.items)'
        )
        if (photos.length !== expectedPhotoCount) {
          throw new Error(`Expected ${expectedPhotoCount} scanned photos, found ${photos.length}`)
        }

        // 2. Navigate to People & Pets tab and confirm onboarding UI
        await evaluate(
          cdp,
          `(() => {
            const btn = [...document.querySelectorAll('nav button')].find(b => b.textContent?.includes('People'));
            if (!btn) throw new Error('People & Pets nav button missing');
            btn.click();
          })()`
        )
        await sleep(300)
        const intro = await evaluate(
          cdp,
          `(() => ({
            text: document.body.innerText,
            hasGetStarted: Boolean(document.querySelector('[data-testid="people-get-started-btn"]'))
          }))()`
        )
        if (!intro.hasGetStarted || !intro.text.includes('Find people and pets in your photos')) {
          throw new Error('People & Pets Get started screen not displayed as expected')
        }

        // 3. Click "Get started" -> triggers model download + automatic recognition
        const tRecognitionStart = Date.now()
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-get-started-btn"]').click()`
        )

        const recDeadline = Date.now() + 120_000
        let progress = null
        while (Date.now() < recDeadline) {
          progress = await evaluate(cdp, 'window.api.getPeopleIndexProgress()')
          if (progress?.failedPhotos > 0) {
            console.log(
              '[verify:people-pets] progress update with failure:',
              JSON.stringify(progress)
            )
            break
          }
          if (progress?.status === 'completed') break
          if (progress?.status === 'failed') {
            throw new Error(`Recognition failed: ${progress.errorMessage}`)
          }
          await sleep(1000)
        }
        const wallMs = Date.now() - tRecognitionStart
        if (progress?.status !== 'completed') {
          throw new Error(`Recognition did not complete cleanly: ${JSON.stringify(progress)}`)
        }
        if (progress.processedPhotos !== expectedPhotoCount) {
          throw new Error(
            `Expected ${expectedPhotoCount} processed photos, got ${progress.processedPhotos}`
          )
        }

        // 4. Verify real multi-subject detections on family, two dogs, and mixed human+pet photos
        const byName = Object.fromEntries(photos.map((p) => [p.fileName, p.id]))
        const obamaObs = await evaluate(
          cdp,
          `window.api.getPhotoObservations(${byName['human_obama_family_2011.jpg']})`
        )
        const twoDogsObs = await evaluate(
          cdp,
          `window.api.getPhotoObservations(${byName['pet_golden_two_dogs_unknown.jpg']})`
        )
        const mixedObs = await evaluate(
          cdp,
          `window.api.getPhotoObservations(${byName['mixed_human_and_dog.jpg']})`
        )
        const boRefObs = await evaluate(
          cdp,
          `window.api.getPhotoObservations(${byName['pet_bo_ref_portrait.jpg']})`
        )
        const sunnyRefObs = await evaluate(
          cdp,
          `window.api.getPhotoObservations(${byName['pet_sunny_ref_2013.jpg']})`
        )

        const obamaFaces = obamaObs.observations.filter((o) => o.subjectKind === 'human_face')
        const twoDogsPets = twoDogsObs.observations.filter((o) => o.subjectKind === 'pet')
        const mixedFaces = mixedObs.observations.filter((o) => o.subjectKind === 'human_face')
        const mixedPets = mixedObs.observations.filter((o) => o.subjectKind === 'pet')

        if (obamaFaces.length < 2) {
          throw new Error(`Expected >=2 faces in obama family photo, got ${obamaFaces.length}`)
        }
        if (twoDogsPets.length < 2) {
          throw new Error(`Expected >=2 dogs in two-dogs photo, got ${twoDogsPets.length}`)
        }
        if (mixedFaces.length < 1 || mixedPets.length < 1) {
          throw new Error(
            `Expected human+pet in mixed_human_and_dog.jpg, got ${mixedFaces.length} faces / ${mixedPets.length} pets`
          )
        }

        // 5. Real UI naming workflow: find the 4-photo unnamed Obama group, name it via inline card UI,
        // verify counts & 4 photos preserved, inspect detail gallery, and test Start naming guided flow
        await sleep(500)
        const preNaming = await evaluate(
          cdp,
          `(() => {
            const list = [...document.querySelectorAll('.people-card')].map((card) => {
              const id = (card.getAttribute('data-testid') || '').replace('people-card-', '');
              const meta = card.querySelector('.people-card-meta')?.textContent || '';
              const title = card.querySelector('.people-card-name')?.textContent || '';
              const hasAddBtn = Boolean(card.querySelector('[data-testid="people-card-add-name-' + id + '"]'));
              return { id, meta, title, hasAddBtn };
            });
            return {
              subtitle: document.querySelector('[data-testid="people-header-subtitle"]')?.textContent || '',
              everyoneTab: document.querySelector('[data-testid="people-filter-everyone"]')?.textContent || '',
              unnamedTab: document.querySelector('[data-testid="people-filter-unnamed"]')?.textContent || '',
              hasStartNaming: Boolean(document.querySelector('[data-testid="people-start-naming-btn"]')),
              cards: list
            };
          })()`
        )
        const obamaCard = preNaming.cards.find(
          (c) => c.meta.includes('Person') && c.meta.includes('4 photos') && c.hasAddBtn
        )
        if (!obamaCard) {
          throw new Error(
            `Expected unnamed 4-photo Obama card with visible Add name button. Got: ${JSON.stringify(preNaming)}`
          )
        }
        if (obamaCard.title !== 'Who is this?') {
          throw new Error(`Expected unnamed card title "Who is this?", got "${obamaCard.title}"`)
        }
        if (!preNaming.hasStartNaming) {
          throw new Error('Expected Start naming button when unnamed profiles exist')
        }

        if (screenshotsDir) {
          await captureScreenshot(cdp, join(screenshotsDir, '01-gallery-unnamed.png'))
        }

        // Open inline naming editor on the 4-photo Obama card
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-card-add-name-${obamaCard.id}"]').click()`
        )
        await sleep(200)
        const inlineState = await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="people-card-name-input-${obamaCard.id}"]');
            return { hasInput: Boolean(input), isFocused: document.activeElement === input };
          })()`
        )
        if (!inlineState.hasInput || !inlineState.isFocused) {
          throw new Error(`Expected focused inline name input: ${JSON.stringify(inlineState)}`)
        }
        if (screenshotsDir) {
          await captureScreenshot(cdp, join(screenshotsDir, '02-inline-naming.png'))
        }

        // Type "Barack Obama" via native React setter & submit
        await evaluate(
          cdp,
          `(() => {
            const input = document.querySelector('[data-testid="people-card-name-input-${obamaCard.id}"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, 'Barack Obama');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`
        )
        await sleep(100)
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-card-save-btn-${obamaCard.id}"]').click()`
        )

        const postNamingDeadline = Date.now() + 8_000
        let postNaming = null
        while (Date.now() < postNamingDeadline) {
          postNaming = await evaluate(
            cdp,
            `(() => {
              const card = document.querySelector('[data-testid="people-card-${obamaCard.id}"]');
              return {
                cardTitle: card?.querySelector('.people-card-name')?.textContent || '',
                cardMeta: card?.querySelector('.people-card-meta')?.textContent || '',
                everyoneTab: document.querySelector('[data-testid="people-filter-everyone"]')?.textContent || '',
                unnamedTab: document.querySelector('[data-testid="people-filter-unnamed"]')?.textContent || '',
                subtitle: document.querySelector('[data-testid="people-header-subtitle"]')?.textContent || '',
                inDetailView: Boolean(document.querySelector('[data-testid="people-detail-view"]'))
              };
            })()`
          )
          if (postNaming.cardTitle === 'Barack Obama') break
          await sleep(150)
        }
        if (postNaming.cardTitle !== 'Barack Obama' || !postNaming.cardMeta.includes('4 photos')) {
          throw new Error(
            `Obama card did not preserve 4 photos after naming: ${JSON.stringify(postNaming)}`
          )
        }
        if (postNaming.inDetailView) {
          throw new Error('Inline card naming unexpectedly navigated away from gallery')
        }
        const beforeEveryoneNum = Number(preNaming.everyoneTab.match(/\((\d+)\)/)?.[1] ?? -1)
        const afterEveryoneNum = Number(postNaming.everyoneTab.match(/\((\d+)\)/)?.[1] ?? -1)
        const beforeUnnamedNum = Number(preNaming.unnamedTab.match(/\((\d+)\)/)?.[1] ?? -1)
        const afterUnnamedNum = Number(postNaming.unnamedTab.match(/\((\d+)\)/)?.[1] ?? -1)
        if (afterEveryoneNum !== beforeEveryoneNum || afterUnnamedNum !== beforeUnnamedNum - 1) {
          throw new Error(
            `Identity counts mismatch after naming: before=(${beforeEveryoneNum}, ${beforeUnnamedNum}) after=(${afterEveryoneNum}, ${afterUnnamedNum})`
          )
        }

        // Open Guided Naming modal briefly to verify flow & capture screenshot
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-start-naming-btn"]').click()`
        )
        await sleep(300)
        const hasGuided = await evaluate(
          cdp,
          `Boolean(document.querySelector('[data-testid="people-guided-naming-modal"]'))`
        )
        if (!hasGuided) {
          throw new Error('Guided naming modal did not open')
        }
        if (screenshotsDir) {
          await captureScreenshot(cdp, join(screenshotsDir, '04-guided-naming.png'))
        }
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-guided-done-btn"]').click()`
        )
        await sleep(200)

        // Click Barack Obama's card portrait to open detail view and verify 4 photos
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="people-card-${obamaCard.id}"] .people-card-btn').click()`
        )
        await sleep(500)
        const detailState = await evaluate(
          cdp,
          `(() => ({
            name: document.querySelector('[data-testid="people-detail-name"]')?.textContent || '',
            photoCards: document.querySelectorAll('.people-photo-card').length
          }))()`
        )
        if (detailState.name !== 'Barack Obama' || detailState.photoCards !== 4) {
          throw new Error(`Barack Obama detail view mismatch: ${JSON.stringify(detailState)}`)
        }
        if (screenshotsDir) {
          await captureScreenshot(cdp, join(screenshotsDir, '03-detail-named-obama.png'))
        }

        // Verify recognized name appears automatically in Photos gallery & Media Viewer
        // with face boxes hidden by default and independently toggleable!
        await evaluate(
          cdp,
          `(() => {
            const btn = document.querySelector('[data-testid="nav-photos"]') || [...document.querySelectorAll('nav button')].find(b => b.textContent?.includes('Photos'));
            btn?.click();
          })()`
        )
        await sleep(800)
        const photosNamesCheck = await evaluate(
          cdp,
          `(() => {
            const peopleEls = [...document.querySelectorAll('[data-testid^="photo-card-people-"]')];
            return {
              count: peopleEls.length,
              hasObama: peopleEls.some((el) => (el.textContent || '').includes('Barack Obama'))
            };
          })()`
        )
        if (!photosNamesCheck.hasObama) {
          throw new Error(
            `Photos gallery did not show Barack Obama name beneath thumbnails automatically: ${JSON.stringify(photosNamesCheck)}`
          )
        }
        if (screenshotsDir) {
          await captureScreenshot(cdp, join(screenshotsDir, '05-photos-with-names.png'))
        }
        // Open a named Barack Obama photo inside Media Viewer
        await evaluate(
          cdp,
          `(() => {
            const link = [...document.querySelectorAll('[data-testid^="photo-card-person-link-"]')].find((el) => (el.textContent || '').includes('Barack Obama'));
            const card = link?.closest('.photo-card');
            card?.querySelector('.photo-card-open-btn')?.click();
          })()`
        )
        await sleep(600)
        const viewerCheck = await evaluate(
          cdp,
          `(() => ({
            stripText: document.querySelector('[data-testid="viewer-recognized-names-strip"]')?.textContent || '',
            boxesVisibleByDefault: Boolean(document.querySelector('[data-testid="viewer-transform-frame"]'))
          }))()`
        )
        if (!viewerCheck.stripText.includes('Barack Obama')) {
          throw new Error(
            `Media Viewer did not automatically show Barack Obama name strip: ${JSON.stringify(viewerCheck)}`
          )
        }
        if (viewerCheck.boxesVisibleByDefault) {
          throw new Error('Media Viewer must keep face boxes hidden by default')
        }
        if (screenshotsDir) {
          await captureScreenshot(cdp, join(screenshotsDir, '06-viewer-name-strip-no-boxes.png'))
        }
        // Toggle boxes ON independently of names
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="viewer-toggle-people-btn"]')?.click()`
        )
        await sleep(250)
        const afterBoxToggle = await evaluate(
          cdp,
          `({
            boxesVisible: Boolean(document.querySelector('[data-testid="viewer-transform-frame"]')),
            stripVisible: Boolean(document.querySelector('[data-testid="viewer-recognized-names-strip"]'))
          })`
        )
        if (!afterBoxToggle.boxesVisible || !afterBoxToggle.stripVisible) {
          throw new Error(
            `Expected independent box toggle to keep names visible: ${JSON.stringify(afterBoxToggle)}`
          )
        }
        // Reset boxes off so default state stays clean, then close viewer
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="viewer-toggle-people-btn"]')?.click()`
        )
        await evaluate(
          cdp,
          `document.querySelector('[data-testid="photos-original-close-btn"]')?.click()`
        )
        await sleep(250)

        // 6. Confirm identity "Bo", reject Bo on Sunny's observation, test merge + undo
        const boDet = boRefObs.observations.find((o) => o.subjectKind === 'pet')
        const sunnyDet = sunnyRefObs.observations.find((o) => o.subjectKind === 'pet')
        if (!boDet || !sunnyDet) throw new Error('Missing dog detection on Bo or Sunny ref')

        const createdBo = await evaluate(
          cdp,
          `window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Bo' })`
        )
        const boId = createdBo.identity.id
        await evaluate(
          cdp,
          `window.api.assignObservation(${JSON.stringify({
            observationId: boDet.id,
            action: 'confirm',
            identityId: boId
          })})`
        )
        await evaluate(
          cdp,
          `window.api.assignObservation(${JSON.stringify({
            observationId: sunnyDet.id,
            action: 'reject',
            identityId: boId
          })})`
        )

        // Merge + undo sanity check
        const tempA = await evaluate(
          cdp,
          `window.api.createIdentity({ kind: 'person', displayName: 'Temp Merge A' })`
        )
        const tempB = await evaluate(
          cdp,
          `window.api.createIdentity({ kind: 'person', displayName: 'Temp Merge B' })`
        )
        await evaluate(
          cdp,
          `window.api.mergeIdentities(${JSON.stringify({
            sourceIdentityId: tempA.identity.id,
            targetIdentityId: tempB.identity.id
          })})`
        )
        const undoRes = await evaluate(cdp, `window.api.undoPeopleAction()`)
        if (!undoRes?.undone) throw new Error('Expected merge undo to succeed')
        await evaluate(cdp, `window.api.deleteIdentity(${JSON.stringify(tempA.identity.id)})`)
        await evaluate(cdp, `window.api.deleteIdentity(${JSON.stringify(tempB.identity.id)})`)

        // 6. Switch execution provider to CPU and create manual rabbit observation
        const cpuStatus = await evaluate(
          cdp,
          `window.api.setPeopleExecutionProvider({ executionProvider: 'cpu' })`
        )
        if (cpuStatus.executionProvider !== 'cpu') {
          throw new Error('Failed to switch execution provider to cpu')
        }
        const tManualStart = Date.now()
        const manualRes = await evaluate(
          cdp,
          `window.api.createManualObservation(${JSON.stringify({
            fileLocationId: byName['negative_utah_dunes.jpg'],
            subjectKind: 'pet',
            species: 'rabbit',
            bbox: { x: 0.25, y: 0.25, w: 0.4, h: 0.4 },
            newIdentity: { kind: 'pet', species: 'rabbit', displayName: 'Clover' }
          })})`
        )
        const cpuManualMs = Date.now() - tManualStart
        if (!manualRes?.success) throw new Error('Manual rabbit observation failed')
        await evaluate(
          cdp,
          `window.api.deleteIdentity(${JSON.stringify(manualRes.observation.identityId)})`
        )

        return {
          wallMs,
          cpuManualMs,
          executionProviderUsed: progress.executionProviderUsed,
          detectedFaces: progress.detectedFaces,
          detectedPets: progress.detectedPets,
          boId,
          obamaId: obamaCard.id,
          expectedEveryoneCount: afterEveryoneNum,
          expectedUnnamedCount: afterUnnamedNum,
          sunnyId: sunnyDet.id,
          boPhotoId: byName['pet_bo_ref_portrait.jpg'],
          sunnyPhotoId: byName['pet_sunny_ref_2013.jpg']
        }
      }
    })

    // 7. Cold restart on the SAME disposable profile to verify persistence across restarts
    const restartCheck = await runSession({
      userDataDir,
      envExtra: {},
      fn: async (cdp) => {
        await evaluate(
          cdp,
          `(() => {
            const btn = [...document.querySelectorAll('nav button')].find(b => b.textContent?.includes('People'));
            btn?.click();
          })()`
        )
        await sleep(600)
        const obamaUiAfterRestart = await evaluate(
          cdp,
          `(() => {
            const card = document.querySelector('[data-testid="people-card-${pass1.obamaId}"]');
            return {
              title: card?.querySelector('.people-card-name')?.textContent || '',
              meta: card?.querySelector('.people-card-meta')?.textContent || '',
              everyoneTab: document.querySelector('[data-testid="people-filter-everyone"]')?.textContent || ''
            };
          })()`
        )
        const obamaDetail = await evaluate(
          cdp,
          `window.api.getIdentityDetail(${JSON.stringify(pass1.obamaId)})`
        )
        const boDetail = await evaluate(
          cdp,
          `window.api.getIdentityDetail(${JSON.stringify(pass1.boId)})`
        )
        const matched = await evaluate(
          cdp,
          `(async () => {
          const query = 'Show me photos of Bo'
          const photos = await window.api.searchPhotosMetadataAware({queryText: query})
          const unified = await window.api.getPhotosPage({filenameQuery: query, matchNamedSubjects:true, offset:0,limit:50})
          const age = await window.api.searchPhotosMetadataAware({queryText:'Bo as a puppy'})
          if(age.totalMatched !== 0 || !age.interpretedFilters.subjectNotice?.includes('birthday')) throw new Error('Missing birthday did not prompt for a date')
          const sorted = await window.api.getPhotosPage({filenameQuery:'Bo without other dogs earliest to latest',matchNamedSubjects:true,offset:0,limit:50})
          if(!sorted.matchedSubjects || !sorted.subjectNotice?.includes('miss dogs')) throw new Error('Missing exclusion coverage notice')
          return {ids: photos.items.map(item=>item.photo.id), unified:unified.items.map(item=>item.id), mode:photos.mode}
        })()`
        )
        if (
          matched.mode !== 'metadata_only' ||
          !matched.ids.includes(pass1.boPhotoId) ||
          matched.ids.includes(pass1.sunnyPhotoId) ||
          JSON.stringify(matched.ids.sort()) !== JSON.stringify(matched.unified.sort())
        ) {
          throw new Error(
            `Inconsistent named pet results after restart: ${JSON.stringify(matched)}`
          )
        }
        const sunnyObsAfter = await evaluate(
          cdp,
          `window.api.getPhotoObservations(${pass1.sunnyPhotoId})`
        )
        const sunnyItem = sunnyObsAfter.observations.find((o) => o.id === pass1.sunnyId)
        return {
          obamaUiAfterRestart,
          obamaName: obamaDetail?.identity?.displayName ?? null,
          obamaPhotoCount: obamaDetail?.identity?.photoCount ?? 0,
          boName: boDetail?.identity?.displayName ?? null,
          boConfirmedCount: boDetail?.identity?.confirmedCount ?? 0,
          sunnySuggestedId: sunnyItem?.suggestedIdentityId ?? null,
          sunnyAssignedId: sunnyItem?.identityId ?? null
        }
      }
    })

    if (
      restartCheck.obamaName !== 'Barack Obama' ||
      restartCheck.obamaPhotoCount !== 4 ||
      restartCheck.obamaUiAfterRestart.title !== 'Barack Obama' ||
      !restartCheck.obamaUiAfterRestart.meta.includes('4 photos')
    ) {
      throw new Error(
        `Barack Obama 4-photo state did not persist across restart: ${JSON.stringify(restartCheck)}`
      )
    }
    if (restartCheck.boName !== 'Bo' || restartCheck.boConfirmedCount < 1) {
      throw new Error(`Bo did not persist across restart: ${JSON.stringify(restartCheck)}`)
    }
    if (
      restartCheck.sunnySuggestedId === pass1.boId ||
      restartCheck.sunnyAssignedId === pass1.boId
    ) {
      throw new Error(`Rejected Bo match returned after restart: ${JSON.stringify(restartCheck)}`)
    }

    for (const [name, expectedSha] of hashesBefore.entries()) {
      const actualSha = sha256File(join(sourcesDir, name))
      if (actualSha !== expectedSha) {
        throw new Error(`Source file modified! ${name}: ${expectedSha} -> ${actualSha}`)
      }
    }

    console.log(
      `[verify:people-pets] PASSED (${mode}): provider=${pass1.executionProviderUsed}, ` +
        `faces=${pass1.detectedFaces}, pets=${pass1.detectedPets}, wallMs=${pass1.wallMs}, ` +
        `cpuManualRabbitMs=${pass1.cpuManualMs}, restartPersisted=${restartCheck.boName}, ` +
        `sourceSha256Invariance=${hashesBefore.size}/${hashesBefore.size}`
    )
  } catch (err) {
    try {
      const dbPath = join(userDataDir, 'vault-catalog.db')
      if (existsSync(dbPath)) {
        const db = new DatabaseSync(dbPath, { readOnly: true })
        const errs = db
          .prepare(
            "SELECT original_path, status, error_code, error_message FROM identity_index_job_items WHERE status = 'failed' LIMIT 5;"
          )
          .all()
        console.error('[verify:people-pets] Failed job items:', JSON.stringify(errs))
        db.close()
      }
    } catch {
      // ignore diag error
    }
    throw err
  } finally {
    await new Promise((ok) => server.close(() => ok()))
    rmSync(workRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[verify:people-pets] FAILED:', err)
  process.exit(1)
})
