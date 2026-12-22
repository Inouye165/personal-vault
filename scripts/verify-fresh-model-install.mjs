#!/usr/bin/env node
/**
 * Acceptance 1 — Fresh Model Installation (Empty Cache, Live Upstream URLs)
 *
 * Launches the unpacked `Personal Vault.exe` in isolated TEST MODE with a
 * completely empty model cache (zero pre-copied model files) and drives the
 * real application model installation workflow to download and SHA-256 verify:
 *   - People & Pets: YuNet, SFace, RT-DETR R50vd quantized, DINOv2 Small ONNX
 *   - Photo/Video/Doc Visual Search: CLIP ViT-B/32 quantized (7 artifacts)
 *   - Document Semantic Search: BGE-small-en-v1.5 quantized (5 artifacts)
 *   - Document OCR: Tesseract eng.traineddata (1 artifact)
 *
 * Also verifies:
 *   1. Download failure handling (local HTTP 404 server on clean profile)
 *   2. Interrupted installation + clean retry (cancel mid-download)
 *   3. Corrupted cache detection on restart + self-healing re-download
 *   4. Application restart preserving ready state across all 4 managers
 *   5. Automatic video indexing / processing triggered right after install
 *   6. Exact byte size & SHA-256 verification of every downloaded file
 *
 * Copies verified artifacts to gitignored `temp/fresh-verified-models/` so
 * subsequent acceptance scripts can reuse them without redundant downloads.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const unpackedDir = process.env.PV_UNPACKED_DIR || join(root, 'dist', 'win-unpacked')
const exe = join(unpackedDir, 'Personal Vault.exe')
const ffmpegBin = join(unpackedDir, 'resources', 'bin', 'ffmpeg.exe')
const testRoot = join(root, 'temp', 'fresh-model-acceptance')
const reusableModelsRoot = join(root, 'temp', 'fresh-verified-models')

const EXPECTED_ARTIFACTS = {
  people: [
    [
      'active/yunet/face_detection_yunet_2023mar.onnx',
      232589,
      '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'
    ],
    [
      'active/sface/face_recognition_sface_2021dec.onnx',
      38696353,
      '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'
    ],
    [
      'active/rtdetr_r50vd/model_quantized.onnx',
      45463461,
      '0d24ff05f00509f63d8eb374666cbd6be24eeaffc3148ea076ce464d12971b14'
    ],
    [
      'active/dinov2_small/model.onnx',
      88513997,
      '6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18'
    ]
  ],
  semantic: [
    ['config.json', 4524, '493ef57ff783e42d1530c91b53469b7fdf8db8a9c1408e86998fcb7899a4f495'],
    [
      'preprocessor_config.json',
      520,
      '6f638fb9401a6d6296feff533ee7efe657b787c49f954f82f5906b36ef2a1b1f'
    ],
    ['tokenizer.json', 2224119, 'f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd'],
    [
      'tokenizer_config.json',
      775,
      '60ba2912bc6344c94bc16bbdec27fa1209409167b6f2fdf3cfe9e65462ea3967'
    ],
    [
      'special_tokens_map.json',
      472,
      'c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac'
    ],
    [
      'onnx/vision_model_quantized.onnx',
      89117001,
      '583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299'
    ],
    [
      'onnx/text_model_quantized.onnx',
      64504507,
      '73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a'
    ]
  ],
  docSemantic: [
    ['config.json', 683, 'fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350'],
    ['tokenizer.json', 711396, 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66'],
    [
      'tokenizer_config.json',
      366,
      '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3'
    ],
    [
      'special_tokens_map.json',
      125,
      'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3'
    ],
    [
      'onnx/model_quantized.onnx',
      34014426,
      '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4'
    ]
  ],
  ocr: [
    ['eng.traineddata', 4113088, '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2']
  ]
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
  })
}

async function waitForPage(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await r.json()
      const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch {
      /* waiting */
    }
    await sleep(250)
  }
  throw new Error('Timed out waiting for packaged Electron window')
}

function connectCdp(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url)
    let id = 1
    const pending = new Map()
    const errors = []
    ws.onerror = () => rej(new Error('CDP connection failed'))
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data))
      if (d.id && pending.has(d.id)) {
        const { ok, bad } = pending.get(d.id)
        pending.delete(d.id)
        d.error ? bad(new Error(d.error.message)) : ok(d.result)
      } else if (d.method === 'Runtime.exceptionThrown') {
        errors.push(d.params?.exceptionDetails?.text || 'uncaught exception')
      }
    }
    ws.onopen = () =>
      res({
        errors,
        send: (method, params = {}, timeoutMs = 300_000) =>
          new Promise((ok, bad) => {
            const msgId = id++
            const timer = setTimeout(() => {
              pending.delete(msgId)
              bad(new Error(`CDP timeout: ${method}`))
            }, timeoutMs)
            pending.set(msgId, {
              ok: (val) => {
                clearTimeout(timer)
                ok(val)
              },
              bad: (err) => {
                clearTimeout(timer)
                bad(err)
              }
            })
            ws.send(JSON.stringify({ id: msgId, method, params }))
          }),
        close: () => ws.close()
      })
  })
}

async function launchApp({ sandboxRoot, userDataDir, extraEnv = {} }) {
  mkdirSync(userDataDir, { recursive: true })
  const port = await freePort()
  const cleanEnv = { ...process.env, ...extraEnv }
  delete cleanEnv.PV_FFMPEG_PATH
  delete cleanEnv.PV_FFPROBE_PATH
  cleanEnv.PATH = ''
  cleanEnv.PV_TEST_MODE = '1'
  cleanEnv.PV_TEST_ROOT = sandboxRoot

  const child = spawn(
    exe,
    [
      '--test-mode',
      `--test-root=${sandboxRoot}`,
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${port}`
    ],
    { env: cleanEnv, stdio: 'ignore' }
  )

  const page = await waitForPage(port, Date.now() + 30_000)
  const cdp = await connectCdp(page.webSocketDebuggerUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const ok = await cdp.send('Runtime.evaluate', {
      expression:
        'Boolean(window.api && window.api.getPeopleModelStatus && window.api.downloadSemanticModel && window.api.downloadDocSemanticModel && window.api.downloadOcrModel)',
      returnByValue: true
    })
    if (ok.result?.value) break
    await sleep(250)
  }

  return {
    child,
    cdp,
    stop: async () => {
      try {
        cdp.close()
      } catch {
        /* ignore */
      }
      if (child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      }
      await sleep(600)
    }
  }
}

function findSingleSubdir(baseDir) {
  if (!existsSync(baseDir)) return null
  const entries = readdirSync(baseDir, { withFileTypes: true }).filter(
    (e) => e.isDirectory() && !e.name.startsWith('.')
  )
  return entries.length > 0 ? join(baseDir, entries[0].name) : null
}

function verifyArtifacts(baseDir, list, label) {
  if (!baseDir || !existsSync(baseDir)) {
    throw new Error(`[${label}] Missing model dir: ${baseDir}`)
  }
  for (const [rel, expectedSize, expectedSha] of list) {
    const full = join(baseDir, ...rel.split('/'))
    if (!existsSync(full)) throw new Error(`[${label}] Missing artifact: ${rel}`)
    const actualSize = statSync(full).size
    if (actualSize !== expectedSize) {
      throw new Error(
        `[${label}] Size mismatch for ${rel}: expected ${expectedSize}, got ${actualSize}`
      )
    }
    const actualSha = sha256File(full)
    if (actualSha !== expectedSha) {
      throw new Error(
        `[${label}] SHA-256 mismatch for ${rel}: expected ${expectedSha}, got ${actualSha}`
      )
    }
  }
  console.log(`[fresh-models] VERIFIED ${label}: ${list.length} artifacts (exact size + SHA-256)`)
}

function makeSampleMedia(mediaDir) {
  mkdirSync(mediaDir, { recursive: true })
  const photoFixture = join(root, 'temp', 'independent-identity-fixtures', 'elena_enroll_1.jpg')
  if (existsSync(photoFixture)) {
    cpSync(photoFixture, join(mediaDir, 'sample_person.jpg'))
  }
  const dogFixture = join(root, 'temp', 'independent-identity-fixtures', 'bo_enroll_1.jpg')
  if (existsSync(dogFixture)) {
    cpSync(dogFixture, join(mediaDir, 'sample_dog.jpg'))
  }
  if (existsSync(ffmpegBin)) {
    const vidOut = join(mediaDir, 'sample_clip.mp4')
    const srcImg = existsSync(dogFixture) ? dogFixture : null
    const args = srcImg
      ? [
          '-y',
          '-loglevel',
          'error',
          '-loop',
          '1',
          '-i',
          srcImg,
          '-t',
          '2',
          '-vf',
          'scale=320:240:force_original_aspect_ratio=decrease,pad=320:240:(ow-iw)/2:(oh-ih)/2',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-r',
          '5',
          vidOut
        ]
      : [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=2:size=320x240:rate=10',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          vidOut
        ]
    const r = spawnSync(ffmpegBin, args, { shell: false })
    if (r.status !== 0) throw new Error(`FFmpeg sample video failed: ${r.stderr?.toString()}`)
  }
}

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing unpacked executable: ${exe}`)
  rmSync(testRoot, { recursive: true, force: true })
  mkdirSync(testRoot, { recursive: true })

  const results = {}

  // --- Phase 1: Download failure handling + mid-download cancel + retry ---
  const failSandbox = join(testRoot, 'fail-sandbox')
  const failProfile = join(failSandbox, 'profile')
  mkdirSync(failProfile, { recursive: true })
  let serverMode = 'fail404'
  const badServer = createHttpServer((req, res) => {
    if (serverMode === 'fail404') {
      res.statusCode = 404
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'Content-Length': '232589' })
    res.write(Buffer.alloc(1024, 1))
    req.on('close', () => {
      try {
        res.end()
      } catch {
        /* ignore */
      }
    })
  })
  await new Promise((res) => badServer.listen(0, '127.0.0.1', res))
  const badPort = badServer.address().port
  let appFail
  try {
    appFail = await launchApp({
      sandboxRoot: failSandbox,
      userDataDir: failProfile,
      extraEnv: {
        PV_ALLOW_LOOPBACK_MODEL_URL: '1',
        PV_PEOPLE_MODEL_BASE_URL: `http://127.0.0.1:${badPort}`
      }
    })
    const failRes = await appFail.cdp.send('Runtime.evaluate', {
      expression: 'window.api.downloadPeopleModels()',
      awaitPromise: true,
      returnByValue: true
    })
    const fv = failRes.result?.value
    console.log(
      '[fresh-models] failure handling result:',
      JSON.stringify({ state: fv?.state, error: fv?.error })
    )
    if (fv?.state !== 'error' || !/404/.test(fv?.error || '')) {
      throw new Error(`Expected error state on HTTP 404, got ${JSON.stringify(fv)}`)
    }
    results.failureHandling = 'PASS'

    // Cancel test
    serverMode = 'slow'
    const cancelRes = await appFail.cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        try {
          const p = window.api.downloadPeopleModels();
          await new Promise(r => setTimeout(r, 300));
          await window.api.cancelPeopleModelDownload();
          return await p;
        } catch (err) {
          return { thrown: err instanceof Error ? err.message : String(err) };
        }
      })()`,
      awaitPromise: true,
      returnByValue: true
    })
    const cv = cancelRes.result?.value
    console.log('[fresh-models] cancel handling result:', JSON.stringify(cancelRes))
    if (cv?.state !== 'unprovisioned') {
      throw new Error(`Expected unprovisioned after cancel, got ${JSON.stringify(cv)}`)
    }
    results.interruptedCancel = 'PASS'
  } finally {
    if (appFail) await appFail.stop()
    await new Promise((res) => badServer.close(res))
  }

  // --- Phase 2: Fresh empty-cache REAL upstream download through packaged Electron app ---
  const liveSandbox = join(testRoot, 'live-sandbox')
  const liveProfile = join(liveSandbox, 'profile')
  const mediaDir = join(liveSandbox, 'media')
  makeSampleMedia(mediaDir)
  mkdirSync(liveProfile, { recursive: true })

  let appLive
  try {
    appLive = await launchApp({ sandboxRoot: liveSandbox, userDataDir: liveProfile })

    // Verify ALL 4 model managers start unprovisioned / missing on empty cache
    const initialStatuses = (
      await appLive.cdp.send('Runtime.evaluate', {
        expression: `(async () => ({
          people: await window.api.getPeopleModelStatus(),
          semantic: await window.api.getSemanticModelStatus(),
          docSemantic: await window.api.getDocSemanticModelStatus(),
          ocr: await window.api.getOcrModelStatus()
        }))()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log(
      '[fresh-models] initial empty-cache states:',
      JSON.stringify({
        people: initialStatuses?.people?.state,
        semantic: initialStatuses?.semantic?.state,
        docSemantic: initialStatuses?.docSemantic?.state,
        ocr: initialStatuses?.ocr?.state
      })
    )
    if (initialStatuses?.people?.state !== 'unprovisioned') {
      throw new Error(
        `Expected people unprovisioned initially, got ${initialStatuses?.people?.state}`
      )
    }
    if (initialStatuses?.semantic?.state !== 'missing') {
      throw new Error(
        `Expected semantic missing initially, got ${initialStatuses?.semantic?.state}`
      )
    }
    if (initialStatuses?.docSemantic?.state !== 'unprovisioned') {
      throw new Error(
        `Expected docSemantic unprovisioned initially, got ${initialStatuses?.docSemantic?.state}`
      )
    }
    if (initialStatuses?.ocr?.state !== 'missing') {
      throw new Error(`Expected ocr missing initially, got ${initialStatuses?.ocr?.state}`)
    }

    // Seed disposable photo + video BEFORE installing models so we verify automatic processing after install
    const scanOut = (
      await appLive.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          await window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] });
          const end = Date.now() + 20000;
          while (Date.now() < end) {
            const p = await window.api.getPhotosPage({ limit: 20, offset: 0 });
            if ((p.items || []).length >= 2) return { count: p.items.length };
            await new Promise(r => setTimeout(r, 300));
          }
          return { count: 0 };
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[fresh-models] pre-install media scan:', JSON.stringify(scanOut))

    // Install ALL 4 model suites directly from live upstream URLs (no overrides, empty cache)
    const t0 = Date.now()
    const installed = (
      await appLive.cdp.send(
        'Runtime.evaluate',
        {
          expression: `(async () => ({
            people: await window.api.downloadPeopleModels(),
            semantic: await window.api.downloadSemanticModel(),
            docSemantic: await window.api.downloadDocSemanticModel(),
            ocr: await window.api.downloadOcrModel()
          }))()`,
          awaitPromise: true,
          returnByValue: true
        },
        300_000
      )
    ).result?.value
    const dlMs = Date.now() - t0
    console.log(
      `[fresh-models] live download completed in ${dlMs} ms:`,
      JSON.stringify({
        people: {
          state: installed?.people?.state,
          humanReady: installed?.people?.humanReady,
          petReady: installed?.people?.petReady,
          err: installed?.people?.error
        },
        semantic: { state: installed?.semantic?.state, err: installed?.semantic?.error },
        docSemantic: { state: installed?.docSemantic?.state, err: installed?.docSemantic?.error },
        ocr: { state: installed?.ocr?.state, err: installed?.ocr?.error }
      })
    )

    if (
      installed?.people?.state !== 'ready' ||
      !installed.people.humanReady ||
      !installed.people.petReady
    ) {
      throw new Error(`People model install failed: ${JSON.stringify(installed?.people)}`)
    }
    if (installed?.semantic?.state !== 'ready') {
      throw new Error(`CLIP semantic model install failed: ${JSON.stringify(installed?.semantic)}`)
    }
    if (installed?.docSemantic?.state !== 'ready') {
      throw new Error(
        `Doc semantic model install failed: ${JSON.stringify(installed?.docSemantic)}`
      )
    }
    if (installed?.ocr?.state !== 'ready') {
      throw new Error(`OCR model install failed: ${JSON.stringify(installed?.ocr)}`)
    }
    results.freshLiveDownload = `PASS (${dlMs} ms)`

    // Verify exact byte size + SHA-256 of every single downloaded artifact on disk
    const peopleDir = join(liveProfile, 'people-models')
    const semanticDir = findSingleSubdir(join(liveProfile, 'semantic-models'))
    const docSemanticDir = findSingleSubdir(join(liveProfile, 'models', 'doc-semantic'))
    const ocrDir = findSingleSubdir(join(liveProfile, 'models', 'ocr'))

    verifyArtifacts(
      peopleDir,
      EXPECTED_ARTIFACTS.people,
      'people-models (YuNet+SFace+RT-DETR+DINOv2)'
    )
    verifyArtifacts(semanticDir, EXPECTED_ARTIFACTS.semantic, 'semantic-models (CLIP ViT-B/32)')
    verifyArtifacts(
      docSemanticDir,
      EXPECTED_ARTIFACTS.docSemantic,
      'doc-semantic-models (BGE-small)'
    )
    verifyArtifacts(ocrDir, EXPECTED_ARTIFACTS.ocr, 'ocr-models (Tesseract eng)')

    // Wait briefly and verify AUTOMATIC video indexing triggered right after model install!
    const autoEnd = Date.now() + 45_000
    let cov = null
    while (Date.now() < autoEnd) {
      cov = (
        await appLive.cdp.send('Runtime.evaluate', {
          expression: 'window.api.getVideoVisualCoverage()',
          awaitPromise: true,
          returnByValue: true
        })
      ).result?.value
      if (cov && cov.indexedVideos >= 1 && cov.pendingIdentityVideos === 0) break
      await sleep(1000)
    }
    console.log('[fresh-models] auto video processing after install:', JSON.stringify(cov))
    if (!cov || cov.indexedVideos < 1) {
      throw new Error(`Expected automatic video indexing after install, got ${JSON.stringify(cov)}`)
    }
    results.automaticPostInstallProcessing = `PASS (indexedVideos=${cov.indexedVideos}, keyframes=${cov.totalKeyframes}, pendingIdentity=${cov.pendingIdentityVideos})`

    // Copy verified freshly downloaded models into gitignored reusable dir for Acceptances 2, 3, 5
    rmSync(reusableModelsRoot, { recursive: true, force: true })
    mkdirSync(reusableModelsRoot, { recursive: true })
    cpSync(peopleDir, join(reusableModelsRoot, 'people-models'), { recursive: true })
    cpSync(join(liveProfile, 'semantic-models'), join(reusableModelsRoot, 'semantic-models'), {
      recursive: true
    })
    cpSync(
      join(liveProfile, 'models', 'doc-semantic'),
      join(reusableModelsRoot, 'models', 'doc-semantic'),
      { recursive: true }
    )
    cpSync(join(liveProfile, 'models', 'ocr'), join(reusableModelsRoot, 'models', 'ocr'), {
      recursive: true
    })

    // Also test real People & Pets recognition start through the app right after install
    const peopleIdx = (
      await appLive.cdp.send(
        'Runtime.evaluate',
        {
          expression: `(async () => {
            await window.api.startPeopleIndexing({ scopeMode: 'all' });
            const end = Date.now() + 40000;
            while (Date.now() < end) {
              const p = await window.api.getPeopleIndexProgress();
              if (p.status === 'completed' || p.status === 'failed') return p;
              await new Promise(r => setTimeout(r, 500));
            }
            return await window.api.getPeopleIndexProgress();
          })()`,
          awaitPromise: true,
          returnByValue: true
        },
        60_000
      )
    ).result?.value
    console.log(
      '[fresh-models] real ONNX people indexing after install:',
      JSON.stringify(peopleIdx)
    )
    if (peopleIdx?.status !== 'completed') {
      throw new Error(`Expected people indexing completed, got ${JSON.stringify(peopleIdx)}`)
    }
    results.recognitionReadiness = `PASS (faces=${peopleIdx.detectedFaces}, pets=${peopleIdx.detectedPets})`

    await appLive.stop()
    appLive = null

    // --- Phase 3: Restart preserves ready state ---
    appLive = await launchApp({ sandboxRoot: liveSandbox, userDataDir: liveProfile })
    const afterRestart = (
      await appLive.cdp.send('Runtime.evaluate', {
        expression: `(async () => ({
          people: await window.api.getPeopleModelStatus(),
          semantic: await window.api.getSemanticModelStatus(),
          docSemantic: await window.api.getDocSemanticModelStatus(),
          ocr: await window.api.getOcrModelStatus()
        }))()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log(
      '[fresh-models] after restart states:',
      JSON.stringify({
        people: afterRestart?.people?.state,
        semantic: afterRestart?.semantic?.state,
        docSemantic: afterRestart?.docSemantic?.state,
        ocr: afterRestart?.ocr?.state
      })
    )
    if (
      afterRestart?.people?.state !== 'ready' ||
      afterRestart?.semantic?.state !== 'ready' ||
      afterRestart?.docSemantic?.state !== 'ready' ||
      afterRestart?.ocr?.state !== 'ready'
    ) {
      throw new Error(
        `Expected all 4 models ready after restart, got ${JSON.stringify(afterRestart)}`
      )
    }
    results.restartPersistence = 'PASS'
    await appLive.stop()
    appLive = null

    // --- Phase 4: Corrupted cache detection + self-healing re-download ---
    const dinoPath = join(liveProfile, 'people-models', 'active', 'dinov2_small', 'model.onnx')
    const dinoBuf = readFileSync(dinoPath)
    dinoBuf[dinoBuf.length - 1] = dinoBuf[dinoBuf.length - 1] ^ 0xff
    writeFileSync(dinoPath, dinoBuf)

    appLive = await launchApp({ sandboxRoot: liveSandbox, userDataDir: liveProfile })
    const corruptStatus = (
      await appLive.cdp.send('Runtime.evaluate', {
        expression: 'window.api.getPeopleModelStatus()',
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log(
      '[fresh-models] corrupt cache detected:',
      JSON.stringify({
        state: corruptStatus?.state,
        humanReady: corruptStatus?.humanReady,
        petReady: corruptStatus?.petReady,
        error: corruptStatus?.error
      })
    )
    if (corruptStatus?.state !== 'error' || corruptStatus?.petReady !== false) {
      throw new Error(`Expected corrupted DINOv2 detection, got ${JSON.stringify(corruptStatus)}`)
    }

    const healedStatus = (
      await appLive.cdp.send(
        'Runtime.evaluate',
        {
          expression: 'window.api.downloadPeopleModels()',
          awaitPromise: true,
          returnByValue: true
        },
        180_000
      )
    ).result?.value
    console.log(
      '[fresh-models] healed after re-download:',
      JSON.stringify({
        state: healedStatus?.state,
        humanReady: healedStatus?.humanReady,
        petReady: healedStatus?.petReady
      })
    )
    if (healedStatus?.state !== 'ready' || !healedStatus?.petReady) {
      throw new Error(`Expected self-healed ready state, got ${JSON.stringify(healedStatus)}`)
    }
    verifyArtifacts(peopleDir, EXPECTED_ARTIFACTS.people, 'people-models (post-heal)')
    results.corruptedCacheDetectionAndHeal = 'PASS'

    if (appLive.cdp.errors.length > 0) {
      throw new Error(`Renderer exceptions: ${appLive.cdp.errors.join('; ')}`)
    }
  } finally {
    if (appLive) await appLive.stop()
    try {
      rmSync(testRoot, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  console.log('[fresh-models] ALL CHECKS PASSED:', JSON.stringify(results, null, 2))
}

main().catch((err) => {
  console.error('[fresh-models] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
