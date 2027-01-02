#!/usr/bin/env node
/**
 * Acceptance 3 — Actual Packaged User Interface Acceptance (TEST MODE)
 *
 * Launches the real unpacked `Personal Vault.exe` with `PATH=""` and zero dev
 * overrides against an isolated disposable TEST MODE sandbox.
 *
 * STRICT RULES:
 * - ZERO `window.api` calls substituted for user actions (all setup, scan,
 *   indexing, naming, search, viewer open, play/pause, seek, recovery, repair,
 *   and source switching go strictly through REAL visible UI controls!).
 * - ZERO `document.createElement('video')` or injected DOM components.
 * - Uses ONLY `<video data-testid="media-viewer-video">` owned by `MediaViewerModal`.
 * - Read-only inspection of actual DOM / `<video>` element properties is allowed.
 * - Captures all 6 required distinct screenshots under `temp/acceptance-screenshots/`:
 *     1. ui-search-video.png
 *     2. ui-search-doc-pictures.png
 *     3. ui-search-named-identity.png
 *     4. ui-viewer-video-playing.png
 *     5. ui-viewer-recovery-controls.png
 *     6. ui-viewer-repaired-playing.png
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join, resolve } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'

const root = resolve(import.meta.dirname, '..')
const unpackedDir = process.env.PV_UNPACKED_DIR || join(root, 'dist', 'win-unpacked')
const exe = join(unpackedDir, 'Personal Vault.exe')
const ffmpegBin = join(unpackedDir, 'resources', 'bin', 'ffmpeg.exe')
const screenshotDir = join(root, 'temp', 'acceptance-screenshots')
const freshModels = join(root, 'temp', 'fresh-verified-models')
const pdFixtures = join(root, 'temp', 'independent-identity-fixtures')
const sandboxRoot = join(root, 'temp', 'packaged-ui-acceptance')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

/** Build a valid PDF containing an embedded JPEG image (XObject DCTDecode). */
async function buildPdfWithEmbeddedImage(jpegPath, labelText) {
  const img = sharp(jpegPath).resize(480, 360, { fit: 'inside' })
  const { data: jpgBuf, info } = await img
    .jpeg({ quality: 88 })
    .toBuffer({ resolveWithObject: true })
  const w = info.width
  const h = info.height
  const safeText = labelText.replace(/[()\\]/g, '')
  const contentStream = `q ${Math.min(400, w)} 0 0 ${Math.min(300, h)} 100 320 cm /Im1 Do Q\nBT /F1 14 Tf 100 280 Td (${safeText}) Tj ET`

  const chunks = []
  const offsets = [0]
  let pos = 0
  const push = (b) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'utf8')
    chunks.push(buf)
    pos += buf.length
  }
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')
  const addObj = (idx, body) => {
    offsets[idx] = pos
    push(`${idx} 0 obj\n`)
    if (Buffer.isBuffer(body)) {
      push(body)
    } else {
      push(body)
    }
    push('\nendobj\n')
  }
  addObj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  addObj(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> /Font << /F1 6 0 R >> >> >>'
  )
  addObj(
    4,
    `<< /Length ${Buffer.byteLength(contentStream)} >>\nstream\n${contentStream}\nendstream`
  )
  offsets[5] = pos
  push(
    `5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpgBuf.length} >>\nstream\n`
  )
  push(jpgBuf)
  push('\nendstream\nendobj\n')
  addObj(6, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  const xrefPos = pos
  push(`xref\n0 7\n0000000000 65535 f \n`)
  for (let i = 1; i <= 6; i++) {
    push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  }
  push(`trailer << /Size 7 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

/** Build a valid DOCX containing an embedded JPEG in word/media/image1.jpeg. */
async function buildDocxWithEmbeddedImage(jpegPath, text) {
  const jpgBuf = await sharp(jpegPath)
    .resize(480, 360, { fit: 'inside' })
    .jpeg({ quality: 88 })
    .toBuffer()
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const zip = zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>'
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>'
    ),
    'word/_rels/document.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.jpeg"/>' +
        '</Relationships>'
    ),
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:r><w:t>${esc}</w:t></w:r></w:p></w:body></w:document>`
    ),
    'word/media/image1.jpeg': new Uint8Array(jpgBuf)
  })
  return Buffer.from(zip)
}

function makeMultiSceneBuffaloVideo(introJpg, buffaloJpg, outMp4) {
  const r = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-loglevel',
      'error',
      '-loop',
      '1',
      '-t',
      '3',
      '-i',
      introJpg,
      '-loop',
      '1',
      '-t',
      '4',
      '-i',
      buffaloJpg,
      '-filter_complex',
      '[0:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=10[v0];' +
        '[1:v]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=10[v1];' +
        '[v0][v1]concat=n=2:v=1:a=0[out]',
      '-map',
      '[out]',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      outMp4
    ],
    { shell: false }
  )
  if (r.status !== 0) throw new Error(`FFmpeg video gen failed: ${r.stderr?.toString()}`)
}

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
        send: (method, params = {}, timeoutMs = 90_000) =>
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

async function launchPackagedApp(profileDir, mediaDir) {
  const port = await freePort()
  const cleanEnv = { ...process.env }
  delete cleanEnv.PV_FFMPEG_PATH
  delete cleanEnv.PV_FFPROBE_PATH
  cleanEnv.PATH = ''
  cleanEnv.PV_TEST_MODE = '1'
  cleanEnv.PV_TEST_ROOT = sandboxRoot
  cleanEnv.PV_TEST_SELECT_ROOTS = mediaDir

  const child = spawn(
    exe,
    [
      '--test-mode',
      `--test-root=${sandboxRoot}`,
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`
    ],
    { env: cleanEnv, stdio: 'ignore' }
  )
  const page = await waitForPage(port, Date.now() + 30_000)
  const cdp = await connectCdp(page.webSocketDebuggerUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false
  })

  const end = Date.now() + 20_000
  while (Date.now() < end) {
    const ready = (
      await cdp.send('Runtime.evaluate', {
        expression:
          'Boolean(document.querySelector("#root") && document.querySelector("#root").children.length > 0)',
        returnByValue: true
      })
    ).result?.value
    if (ready) break
    await sleep(250)
  }
  await sleep(500)

  return {
    cdp,
    stop: async () => {
      try {
        cdp.close()
      } catch {
        /* ignore */
      }
      if (child.pid)
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      await sleep(700)
    }
  }
}

async function waitForSelector(cdp, selector, timeoutMs = 25_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const found = (
      await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
        returnByValue: true
      })
    ).result?.value
    if (found) return
    await sleep(200)
  }
  throw new Error(`Timed out waiting for visible control: ${selector}`)
}

async function clickSelector(cdp, selector, timeoutMs = 25_000) {
  await waitForSelector(cdp, selector, timeoutMs)
  const ok = (
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return true;
      })()`,
      returnByValue: true
    })
  ).result?.value
  if (!ok) throw new Error(`Failed clicking control: ${selector}`)
}

async function setInputValue(cdp, selector, value, submitEnter = false) {
  await waitForSelector(cdp, selector)
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(String(value))});
      else el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (${submitEnter}) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        const form = el.closest('form');
        if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    })()`
  })
}

async function capturePng(cdp, fileName) {
  await sleep(350)
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const buf = Buffer.from(shot.data, 'base64')
  if (buf.length < 5000)
    throw new Error(`Screenshot ${fileName} unexpectedly small (${buf.length} bytes)`)
  const outPath = join(screenshotDir, fileName)
  writeFileSync(outPath, buf)
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12)
  console.log(`[ui-accept] screenshot saved: ${fileName} (${buf.length} bytes, sha=${hash})`)
  return { fileName, path: outPath, hash }
}

async function readVideoState(cdp) {
  return (
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const v = document.querySelector('video[data-testid="media-viewer-video"]');
        if (!v) return null;
        return {
          src: v.currentSrc || v.src || '',
          readyState: v.readyState,
          networkState: v.networkState,
          duration: v.duration,
          videoWidth: v.videoWidth,
          videoHeight: v.videoHeight,
          currentTime: v.currentTime,
          paused: v.paused,
          muted: v.muted,
          error: v.error ? { code: v.error.code, message: v.error.message || '' } : null,
          runtimeFailure: document.querySelector('[data-testid="video-fallback-panel"], [data-testid="photos-original-error"]')?.textContent?.trim() || null
        };
      })()`,
      returnByValue: true
    })
  ).result?.value
}

async function waitForVideoLoaded(cdp, expectedDifferentFromSrc = null) {
  const end = Date.now() + 20_000
  while (Date.now() < end) {
    const st = await readVideoState(cdp)
    if (
      st &&
      st.src.startsWith('pv-media://video/') &&
      (!expectedDifferentFromSrc || st.src !== expectedDifferentFromSrc) &&
      st.readyState >= 2 &&
      st.duration > 0 &&
      st.videoWidth > 0
    ) {
      return st
    }
    await sleep(200)
  }
  const last = await readVideoState(cdp)
  throw new Error(
    `Timed out waiting for MediaViewerModal <video> metadata: ${JSON.stringify(last)}`
  )
}

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing unpacked exe: ${exe}`)
  if (!existsSync(ffmpegBin)) throw new Error(`Missing bundled ffmpeg: ${ffmpegBin}`)
  if (!existsSync(join(freshModels, 'people-models', 'active', 'dinov2_small', 'model.onnx'))) {
    throw new Error(
      'Missing verified models in temp/fresh-verified-models/ — run npm run verify:fresh-models first'
    )
  }
  if (!existsSync(join(pdFixtures, 'buffalo_scene.jpg'))) {
    throw new Error('Missing PD fixtures in temp/independent-identity-fixtures/')
  }

  mkdirSync(screenshotDir, { recursive: true })
  rmSync(sandboxRoot, { recursive: true, force: true })
  const profileDir = join(sandboxRoot, 'profile')
  const mediaDir = join(sandboxRoot, 'media')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(mediaDir, { recursive: true })

  // Pre-seed verified models into test profile so UI runs real ONNX inference immediately
  cpSync(join(freshModels, 'people-models'), join(profileDir, 'people-models'), { recursive: true })
  cpSync(join(freshModels, 'semantic-models'), join(profileDir, 'semantic-models'), {
    recursive: true
  })
  cpSync(join(freshModels, 'models', 'doc-semantic'), join(profileDir, 'models', 'doc-semantic'), {
    recursive: true
  })
  cpSync(join(freshModels, 'models', 'ocr'), join(profileDir, 'models', 'ocr'), { recursive: true })

  // Create realistic disposable fixtures with NEUTRAL filenames for cross-modal "buffalo" test
  const catIntroSrc = join(pdFixtures, 'cat_eval_1.jpg')
  const buffaloSrc = join(pdFixtures, 'buffalo_scene.jpg')
  cpSync(join(pdFixtures, 'elena_enroll_1.jpg'), join(mediaDir, 'portrait_01.jpg'))
  cpSync(join(pdFixtures, 'bo_enroll_1.jpg'), join(mediaDir, 'pet_01.jpg'))
  writeFileSync(
    join(mediaDir, 'field_notes_01.pdf'),
    await buildPdfWithEmbeddedImage(buffaloSrc, 'Wildlife observation archive entry')
  )
  writeFileSync(
    join(mediaDir, 'trip_journal_02.docx'),
    await buildDocxWithEmbeddedImage(buffaloSrc, 'Field journal photo attachment')
  )
  makeMultiSceneBuffaloVideo(catIntroSrc, buffaloSrc, join(mediaDir, 'clip_scenes_01.mp4'))
  writeFileSync(
    join(mediaDir, 'corrupt.mp4'),
    Buffer.from('corrupt-unreadable-video-payload-12345')
  )

  const origHashes = new Map()
  for (const name of [
    'portrait_01.jpg',
    'pet_01.jpg',
    'field_notes_01.pdf',
    'trip_journal_02.docx',
    'clip_scenes_01.mp4',
    'corrupt.mp4'
  ]) {
    origHashes.set(name, sha256File(join(mediaDir, name)))
  }

  const shots = []
  let app = await launchPackagedApp(profileDir, mediaDir)
  try {
    // =========================================================================
    // A. SETUP & INDEXING (STRICTLY THROUGH REAL UI BUTTONS)
    // =========================================================================
    await clickSelector(app.cdp, '[data-testid="onboarding-add-btn"]')
    await clickSelector(app.cdp, '[data-testid="onboarding-pick-folder-btn"]')
    await sleep(600)
    await clickSelector(app.cdp, '[data-testid="onboarding-continue-btn"]')
    // Choose features step -> continue
    if (
      (
        await app.cdp.send('Runtime.evaluate', {
          expression:
            'Boolean(document.querySelector(\'[data-testid="onboarding-continue-btn"]\'))',
          returnByValue: true
        })
      ).result?.value
    ) {
      await clickSelector(app.cdp, '[data-testid="onboarding-continue-btn"]')
    }
    // Wait for preparing step to complete and click Explore library
    await waitForSelector(app.cdp, '[data-testid="onboarding-explore-library-btn"]', 90_000)
    await clickSelector(app.cdp, '[data-testid="onboarding-explore-library-btn"]')
    await sleep(800)
    console.log('[ui-accept] A. Onboarding setup & scan completed via real UI controls.')

    // Open People & Pets via sidebar and start recognition + name person & pet!
    await clickSelector(app.cdp, '[data-testid="nav-people"]')
    await sleep(500)
    const startPeopleBtn = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          if (document.querySelector('[data-testid="people-get-started-btn"]')) return '[data-testid="people-get-started-btn"]';
          if (document.querySelector('[data-testid="people-scan-photos-btn"]')) return '[data-testid="people-scan-photos-btn"]';
          return null;
        })()`,
        returnByValue: true
      })
    ).result?.value
    if (startPeopleBtn) {
      await clickSelector(app.cdp, startPeopleBtn)
    } else {
      console.log('[ui-accept] People & Pets already scanning or showing results.')
    }

    // Wait until real ONNX recognition finishes & shows at least 2 unnamed cards (Elena + Bo)
    const peopleEnd = Date.now() + 90_000
    let unnamedIds = []
    while (Date.now() < peopleEnd) {
      unnamedIds =
        (
          await app.cdp.send('Runtime.evaluate', {
            expression: `Array.from(document.querySelectorAll('[data-testid^="people-card-add-name-"]')).map(b => ({
            id: b.getAttribute('data-testid').replace('people-card-add-name-', ''),
            text: ((b.closest('article.people-card')?.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).trim()
          }))`,
            returnByValue: true
          })
        ).result?.value || []
      if (unnamedIds.length >= 2) break
      await sleep(800)
    }
    console.log('[ui-accept] People & Pets detected unnamed cards:', JSON.stringify(unnamedIds))
    if (unnamedIds.length < 2) {
      throw new Error(
        `Expected >=2 recognized cards (person + pet), got ${JSON.stringify(unnamedIds)}`
      )
    }

    // Name person ("Elena") and pet ("Bo") through real inline card UI controls
    const personCard = unnamedIds.find((c) => /person/i.test(c.text))
    const petCard = unnamedIds.find(
      (c) => (!personCard || c.id !== personCard.id) && /dog|pet|cat/i.test(c.text)
    )
    if (!personCard || !petCard) {
      throw new Error(
        `Could not unambiguously identify person and pet cards from ${JSON.stringify(unnamedIds)}`
      )
    }

    await clickSelector(app.cdp, `[data-testid="people-card-add-name-${personCard.id}"]`)
    await setInputValue(
      app.cdp,
      `[data-testid="people-card-name-input-${personCard.id}"]`,
      'Elena',
      false
    )
    await clickSelector(app.cdp, `[data-testid="people-card-save-btn-${personCard.id}"]`)
    await sleep(600)

    await clickSelector(app.cdp, `[data-testid="people-card-add-name-${petCard.id}"]`)
    await setInputValue(
      app.cdp,
      `[data-testid="people-card-name-input-${petCard.id}"]`,
      'Bo',
      false
    )
    await clickSelector(app.cdp, `[data-testid="people-card-save-btn-${petCard.id}"]`)
    await sleep(600)
    console.log('[ui-accept] Named person "Elena" and pet "Bo" via real UI controls.')

    // =========================================================================
    // B. SEARCH (STRICTLY THROUGH REAL SEARCH INPUT & BUTTONS)
    // =========================================================================
    const submitGlobalSearch = async (query) => {
      const sel = (
        await app.cdp.send('Runtime.evaluate', {
          expression: `(() => {
            if (document.querySelector('[data-testid="home-search-input"]')) return '[data-testid="home-search-input"]';
            if (document.querySelector('input[placeholder*="Search photos"]')) return 'input[placeholder*="Search photos"]';
            if (document.querySelector('input[type="search"]')) return 'input[type="search"]';
            return null;
          })()`,
          returnByValue: true
        })
      ).result?.value
      if (!sel) throw new Error('Could not find global search input')
      await setInputValue(app.cdp, sel, query, true)
      if (sel === '[data-testid="home-search-input"]') {
        const hasBtn = (
          await app.cdp.send('Runtime.evaluate', {
            expression:
              'Boolean(document.querySelector(\'[data-testid="home-search-submit-btn"]\'))',
            returnByValue: true
          })
        ).result?.value
        if (hasBtn) await clickSelector(app.cdp, '[data-testid="home-search-submit-btn"]')
      }
      await sleep(1200)
    }

    // First trigger doc visual picture scan & video visual scan via their REAL UI buttons if pending
    await clickSelector(app.cdp, '[data-testid="nav-home"]')
    await sleep(500)
    await submitGlobalSearch('buffalo')
    await sleep(1000)

    // If pending doc picture scan button is visible, click it!
    const docScanBtnVisible = (
      await app.cdp.send('Runtime.evaluate', {
        expression: 'Boolean(document.querySelector(\'[data-testid="doc-visual-index-btn"]\'))',
        returnByValue: true
      })
    ).result?.value
    if (docScanBtnVisible) {
      await clickSelector(app.cdp, '[data-testid="doc-visual-index-btn"]')
      const end = Date.now() + 90_000
      while (Date.now() < end) {
        const stillBusy = (
          await app.cdp.send('Runtime.evaluate', {
            expression: 'Boolean(document.querySelector(\'[data-testid="doc-visual-stop-btn"]\'))',
            returnByValue: true
          })
        ).result?.value
        if (!stillBusy) break
        await sleep(600)
      }
    }

    // If pending video scan button is visible, click it!
    const vidScanBtnVisible = (
      await app.cdp.send('Runtime.evaluate', {
        expression: 'Boolean(document.querySelector(\'[data-testid="video-search-index-btn"]\'))',
        returnByValue: true
      })
    ).result?.value
    if (vidScanBtnVisible) {
      await clickSelector(app.cdp, '[data-testid="video-search-index-btn"]')
      const end = Date.now() + 90_000
      while (Date.now() < end) {
        const stillBusy = (
          await app.cdp.send('Runtime.evaluate', {
            expression:
              'Boolean(document.querySelector(\'[data-testid="video-search-stop-btn"]\'))',
            returnByValue: true
          })
        ).result?.value
        if (!stillBusy) break
        await sleep(600)
      }
    }

    // Wait for doc/video indexing refresh to settle after clicking scan
    await waitForSelector(app.cdp, '[data-testid="doc-visual-matches-list"]', 20_000)
    await waitForSelector(app.cdp, '[data-testid="video-search-matches-list"]', 20_000)
    const buffaloSummary = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `({
          docMatches: Array.from(document.querySelectorAll('[data-testid^="doc-visual-match-"]')).map(el => el.textContent),
          vidMatches: Array.from(document.querySelectorAll('[data-testid^="video-search-match-"]')).map(el => el.textContent)
        })`,
        returnByValue: true
      })
    ).result?.value
    console.log('[ui-accept] "buffalo" cross-modal search:', JSON.stringify(buffaloSummary))
    if (!buffaloSummary.docMatches.some((t) => /field_notes_01\.pdf/i.test(t))) {
      throw new Error(
        `Expected field_notes_01.pdf in buffalo doc picture matches: ${JSON.stringify(buffaloSummary)}`
      )
    }
    if (!buffaloSummary.docMatches.some((t) => /trip_journal_02\.docx/i.test(t))) {
      throw new Error(
        `Expected trip_journal_02.docx in buffalo doc picture matches: ${JSON.stringify(buffaloSummary)}`
      )
    }
    if (!buffaloSummary.vidMatches.some((t) => /clip_scenes_01\.mp4/i.test(t))) {
      throw new Error(
        `Expected clip_scenes_01.mp4 in buffalo video matches: ${JSON.stringify(buffaloSummary)}`
      )
    }

    await app.cdp.send('Runtime.evaluate', {
      expression:
        'document.querySelector(\'[data-testid="doc-visual-search-section"]\')?.scrollIntoView({ block: "start" })'
    })
    shots.push(await capturePng(app.cdp, 'ui-search-doc-pictures.png'))
    await app.cdp.send('Runtime.evaluate', {
      expression:
        '(() => { const el = document.querySelector(\'[data-testid^="video-search-match-"]\'); el?.scrollIntoView({ block: "center" }); el?.focus?.(); })()'
    })
    await sleep(150)
    shots.push(await capturePng(app.cdp, 'ui-search-video.png'))

    // Click the matching buffalo video result -> verify MediaViewerModal opens at buffalo scene!
    await clickSelector(app.cdp, '[data-testid^="video-search-match-"]')
    const sceneVideoState = await waitForVideoLoaded(app.cdp)
    console.log('[ui-accept] opened matching buffalo video scene:', JSON.stringify(sceneVideoState))
    if (sceneVideoState.currentTime < 2.0) {
      throw new Error(
        `Expected scene jump to buffalo segment (>=2.0s), got currentTime=${sceneVideoState.currentTime}`
      )
    }
    await clickSelector(app.cdp, '[data-testid="photos-original-close-btn"]')
    await sleep(300)

    // Search for a photograph ("portrait_01") & open it in MediaViewerModal
    await submitGlobalSearch('portrait_01')
    await sleep(1000)
    const photoResultBtn = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const btn = Array.from(document.querySelectorAll('button')).find(b => /portrait_01\\.jpg/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')));
          if (!btn) return null;
          btn.scrollIntoView({ block: 'center' });
          btn.click();
          return btn.getAttribute('data-testid') || btn.textContent?.trim() || 'clicked';
        })()`,
        returnByValue: true
      })
    ).result?.value
    if (!photoResultBtn) {
      throw new Error('Expected photograph search result for portrait_01.jpg')
    }
    const imgWaitEnd = Date.now() + 15_000
    let photoLoaded = false
    while (Date.now() < imgWaitEnd) {
      photoLoaded = Boolean(
        (
          await app.cdp.send('Runtime.evaluate', {
            expression: `(() => {
              const closeBtn = document.querySelector('[data-testid="photos-original-close-btn"]');
              if (!closeBtn) return false;
              const img = document.querySelector('[role="dialog"] img, .modal img, img');
              return Boolean(img && img.complete && img.naturalWidth > 0);
            })()`,
            returnByValue: true
          })
        ).result?.value
      )
      if (photoLoaded) break
      await sleep(200)
    }
    if (!photoLoaded) {
      throw new Error('Photograph portrait_01.jpg did not render in MediaViewerModal')
    }
    console.log(`[ui-accept] Photograph search & open verified (${photoResultBtn}).`)
    await clickSelector(app.cdp, '[data-testid="photos-original-close-btn"]')
    await sleep(300)

    // Search for named person ("Elena") & capture screenshot
    await submitGlobalSearch('Elena')
    await sleep(1000)
    const elenaText =
      (
        await app.cdp.send('Runtime.evaluate', {
          expression: 'document.body.innerText',
          returnByValue: true
        })
      ).result?.value || ''
    if (
      !elenaText.includes('Elena') ||
      !elenaText.includes('portrait_01.jpg') ||
      elenaText.includes('pet_01.jpg')
    ) {
      throw new Error(
        `Expected named person Elena to show portrait_01.jpg without pet_01.jpg; snippet=${elenaText.slice(0, 400)}`
      )
    }
    shots.push(await capturePng(app.cdp, 'ui-search-named-identity.png'))

    // Search for named pet ("Bo")
    await submitGlobalSearch('Bo')
    await sleep(1000)
    const boText =
      (
        await app.cdp.send('Runtime.evaluate', {
          expression: 'document.body.innerText',
          returnByValue: true
        })
      ).result?.value || ''
    if (
      !boText.includes('Bo') ||
      !boText.includes('pet_01.jpg') ||
      boText.includes('portrait_01.jpg')
    ) {
      throw new Error(
        `Expected named pet Bo to show pet_01.jpg without portrait_01.jpg; snippet=${boText.slice(0, 400)}`
      )
    }

    // Search for a genuine empty query
    await submitGlobalSearch('zzqxjnonexistent998877')
    await sleep(1500)
    const emptyMatches = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `({
          docMatches: Array.from(document.querySelectorAll('[data-testid^="doc-visual-match-"]')).map(el => el.textContent),
          vidMatches: Array.from(document.querySelectorAll('[data-testid^="video-search-match-"]')).map(el => el.textContent),
          photoCards: document.querySelectorAll('button[data-testid^="photo-open-btn-"]').length
        })`,
        returnByValue: true
      })
    ).result?.value
    console.log('[ui-accept] empty search result:', JSON.stringify(emptyMatches))
    if (
      emptyMatches.docMatches.length !== 0 ||
      emptyMatches.vidMatches.length !== 0 ||
      emptyMatches.photoCards !== 0
    ) {
      throw new Error(`Expected 0 matches for empty query, got ${JSON.stringify(emptyMatches)}`)
    }

    // Search for corrupt.mp4 -> open it -> verify actionable error state!
    await clickSelector(app.cdp, '[data-testid="nav-photos"]')
    await sleep(600)
    const corruptCardId = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const btn = Array.from(document.querySelectorAll('button[data-testid^="photo-open-btn-"]')).find(b => /corrupt\\.mp4/i.test(b.getAttribute('aria-label') || ''));
          return btn ? btn.getAttribute('data-testid') : null;
        })()`,
        returnByValue: true
      })
    ).result?.value
    if (!corruptCardId) {
      throw new Error(
        'Could not find corrupt.mp4 card in Photos view to verify actionable error state'
      )
    }
    await clickSelector(app.cdp, `[data-testid="${corruptCardId}"]`)
    await waitForSelector(app.cdp, '[data-testid="video-fallback-panel"]', 15_000)
    console.log('[ui-accept] Actionable error state verified on corrupt.mp4.')
    await clickSelector(app.cdp, '[data-testid="photos-original-close-btn"]')
    await sleep(300)

    // =========================================================================
    // C. VIDEO WORKFLOW (REAL MediaViewerModal <video> + REAL CONTROLS)
    // =========================================================================
    const validVideoCardId = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const btn = Array.from(document.querySelectorAll('button[data-testid^="photo-open-btn-"]')).find(b => /clip_scenes_01\\.mp4/i.test(b.getAttribute('aria-label') || ''));
          return btn ? btn.getAttribute('data-testid') : null;
        })()`,
        returnByValue: true
      })
    ).result?.value
    if (!validVideoCardId) throw new Error('Could not find clip_scenes_01.mp4 card in Photos view')

    await clickSelector(app.cdp, `[data-testid="${validVideoCardId}"]`)
    const initialVid = await waitForVideoLoaded(app.cdp)
    console.log('[ui-accept] C. Opened real MediaViewerModal <video>:', JSON.stringify(initialVid))

    // Mute via UI button, then Play via UI button, and poll deterministically for playback progress
    await clickSelector(app.cdp, '[data-testid="video-mute-btn"]')
    await clickSelector(app.cdp, '[data-testid="video-play-pause-btn"]')
    let playingState = null
    const playDeadline = Date.now() + 6_000
    while (Date.now() < playDeadline) {
      playingState = await readVideoState(app.cdp)
      if (playingState && !playingState.paused && playingState.currentTime > 0.1) break
      await sleep(150)
    }
    if (!playingState || playingState.paused || playingState.currentTime <= 0.1) {
      throw new Error(
        `Expected advancing currentTime while playing: ${JSON.stringify(playingState)}`
      )
    }
    shots.push(await capturePng(app.cdp, 'ui-viewer-video-playing.png'))

    // Pause via UI button and poll deterministically
    await clickSelector(app.cdp, '[data-testid="video-play-pause-btn"]')
    let pausedState = null
    const pauseDeadline = Date.now() + 3_000
    while (Date.now() < pauseDeadline) {
      pausedState = await readVideoState(app.cdp)
      if (pausedState?.paused) break
      await sleep(100)
    }
    if (!pausedState?.paused) throw new Error('Expected video to pause after clicking Pause')

    // Seek via real seek slider and poll deterministically
    await setInputValue(app.cdp, '[data-testid="video-seek-slider"]', 3.5, false)
    let seekedState = null
    const seekDeadline = Date.now() + 4_000
    while (Date.now() < seekDeadline) {
      seekedState = await readVideoState(app.cdp)
      if (seekedState && Math.abs(seekedState.currentTime - 3.5) < 0.7) break
      await sleep(100)
    }
    console.log('[ui-accept] seeked state:', JSON.stringify(seekedState))
    if (!seekedState || seekedState.currentTime < 2.5) {
      throw new Error(`Seek slider failed: ${JSON.stringify(seekedState)}`)
    }

    // Create compatible copy via real UI button
    await clickSelector(app.cdp, '[data-testid="video-playable-copy-btn"]')
    await waitForSelector(app.cdp, '[data-testid="video-play-recovered-btn"]', 60_000)
    shots.push(await capturePng(app.cdp, 'ui-viewer-recovery-controls.png'))

    // Try repair via real UI button
    await clickSelector(app.cdp, '[data-testid="video-repair-btn"]')
    const waitRep = Date.now() + 60_000
    while (Date.now() < waitRep) {
      const btnText = (
        await app.cdp.send('Runtime.evaluate', {
          expression:
            'document.querySelector(\'[data-testid="video-play-recovered-btn"]\')?.textContent || ""',
          returnByValue: true
        })
      ).result?.value
      if (/play repaired video/i.test(btnText)) break
      await sleep(300)
    }

    // Click "Play repaired video" -> verify real <video> switches src & plays!
    await clickSelector(app.cdp, '[data-testid="video-play-recovered-btn"]')
    const repairedVid = await waitForVideoLoaded(app.cdp, initialVid.src)
    await clickSelector(app.cdp, '[data-testid="video-play-pause-btn"]')
    await sleep(800)
    const repairedPlaying = await readVideoState(app.cdp)
    console.log('[ui-accept] repaired video playing:', JSON.stringify(repairedPlaying))
    if (!repairedPlaying || repairedPlaying.currentTime <= 0.1) {
      throw new Error(`Repaired video failed to advance: ${JSON.stringify(repairedPlaying)}`)
    }
    shots.push(await capturePng(app.cdp, 'ui-viewer-repaired-playing.png'))

    // Switch back to original
    await clickSelector(app.cdp, '[data-testid="video-play-original-btn"]')
    const backToOrig = await waitForVideoLoaded(app.cdp, repairedVid.src)
    if (backToOrig.src !== initialVid.src) {
      console.log('[ui-accept] NOTE: original URL re-issued or switched back:', backToOrig.src)
    }

    // Close and reopen modal -> verify repaired button persists
    await clickSelector(app.cdp, '[data-testid="photos-original-close-btn"]')
    await sleep(300)
    await clickSelector(app.cdp, `[data-testid="${validVideoCardId}"]`)
    await waitForSelector(app.cdp, '[data-testid="video-play-recovered-btn"]', 15_000)

    if (app.cdp.errors.length > 0) {
      throw new Error(`Renderer exceptions: ${app.cdp.errors.join('; ')}`)
    }
  } finally {
    await app.stop()
  }

  // Restart packaged app on same profile -> reopen video -> play repaired version!
  let app2 = await launchPackagedApp(profileDir, mediaDir)
  try {
    await clickSelector(app2.cdp, '[data-testid="nav-photos"]')
    await sleep(700)
    const validVideoCardId = (
      await app2.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const btn = Array.from(document.querySelectorAll('button[data-testid^="photo-open-btn-"]')).find(b => /clip_scenes_01\\.mp4/i.test(b.getAttribute('aria-label') || ''));
          return btn ? btn.getAttribute('data-testid') : null;
        })()`,
        returnByValue: true
      })
    ).result?.value
    if (!validVideoCardId) throw new Error('clip_scenes_01.mp4 missing after restart')
    await clickSelector(app2.cdp, `[data-testid="${validVideoCardId}"]`)
    const origAfterRestart = await waitForVideoLoaded(app2.cdp)
    await clickSelector(app2.cdp, '[data-testid="video-play-recovered-btn"]')
    const repAfterRestart = await waitForVideoLoaded(app2.cdp, origAfterRestart.src)
    console.log('[ui-accept] Restart repaired video loaded:', JSON.stringify(repAfterRestart))
    if (app2.cdp.errors.length > 0) {
      throw new Error(`Renderer exceptions after restart: ${app2.cdp.errors.join('; ')}`)
    }
  } finally {
    await app2.stop()
  }

  // Verify 6 distinct screenshots + SHA-256 invariance of all original fixtures
  const hashes = new Set(shots.map((s) => s.hash))
  if (shots.length !== 6 || hashes.size !== 6) {
    throw new Error(
      `Expected 6 distinct screenshots, got count=${shots.length} unique=${hashes.size}: ${JSON.stringify(shots)}`
    )
  }
  for (const [name, expected] of origHashes.entries()) {
    const actual = sha256File(join(mediaDir, name))
    if (actual !== expected) {
      throw new Error(`Original fixture mutated: ${name}`)
    }
  }

  console.log(
    '[ui-accept] PASSED — All packaged UI workflows, screenshots & SHA-256 invariance verified!'
  )
  rmSync(sandboxRoot, { recursive: true, force: true })
}

main().catch((err) => {
  console.error('[ui-accept] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
