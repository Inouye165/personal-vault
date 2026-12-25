#!/usr/bin/env node
/**
 * Batch A5 — Application-Wide Visual Inventory & Layout Matrix Harness
 *
 * Drives the actual packaged `Personal Vault.exe` in TEST MODE over raw CDP
 * against approved nonpersonal fixtures. Captures screenshots, runs geometry,
 * contrast, accessibility, and technical-language checks across:
 *   - Viewports: 1280x720, 1366x768 (baseline), 1920x1080
 *   - Scaling: 100%, 125%, 150% (Emulation.setDeviceMetricsOverride; never alters OS display)
 *   - Themes: light, dark
 *
 * Outputs outside Git:
 *   D:\workspace\pv-final-evidence\batchA\visual\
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
const pdFixtures = join(root, 'temp', 'independent-identity-fixtures')
const freshModels = join(root, 'temp', 'fresh-verified-models')
const sandboxRoot = join(root, 'temp', 'visual-inventory-sandbox')
const evidenceRoot =
  process.env.PV_VISUAL_EVIDENCE_DIR || 'D:\\workspace\\pv-final-evidence\\batchB\\visual'
const screenshotsRoot = join(evidenceRoot, 'screenshots')

const VIEWPORTS = [
  { w: 1280, h: 720 },
  { w: 1366, h: 768 },
  { w: 1920, h: 1080 }
]
const SCALES = [1, 1.25, 1.5]
const THEMES = ['light', 'dark']
const BASELINE = { w: 1366, h: 768, scale: 1 }

const TECH_TERMS = [
  { term: 'CLIP', re: /\bCLIP\b/g },
  { term: 'BGE', re: /\bBGE\b/g },
  { term: 'ONNX', re: /\bONNX\b/g },
  { term: 'embedding', re: /\bembedding(s)?\b/gi },
  { term: 'inference', re: /\binference\b/gi },
  { term: 'indexing', re: /\bindexing\b/gi },
  { term: 'dimensions', re: /\bdimension(s|al)?\b/gi },
  { term: 'similarity score', re: /\bsimilarity score\b/gi },
  { term: 'SHA-256', re: /\bSHA-256\b/gi },
  { term: 'catalog', re: /\bcatalog\b/gi },
  { term: 'database', re: /\bdatabase\b/gi },
  { term: 'OCR', re: /\bOCR\b/g },
  { term: 'semantic', re: /\bsemantic\b/gi },
  { term: 'Partial', re: /\bPartial\b/g }
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function buildSimplePdf(title, lines) {
  const safe = (s) => s.replace(/[()\\]/g, '')
  const body = [title, ...lines]
    .map((l, i) => `BT /F1 ${i === 0 ? 15 : 11} Tf 60 ${740 - i * 18} Td (${safe(l)}) Tj ET`)
    .join('\n')
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(body)} >> stream\n${body}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += o
  }
  const xrefOffset = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function buildSimpleDocx(title, paragraphs) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const pXml = [title, ...paragraphs]
    .map((p) => `<w:p><w:r><w:t>${esc(p)}</w:t></w:r></w:p>`)
    .join('')
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
          '</Types>'
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
          '</Relationships>'
      ),
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${pXml}</w:body></w:document>`
      )
    })
  )
}

async function generateFixtures(mediaDir) {
  mkdirSync(mediaDir, { recursive: true })
  // Approved public-domain portraits, pets, and scenes (neutral filenames)
  const copyList = [
    ['elena_enroll_1.jpg', 'portrait_elena_1.jpg'],
    ['elena_enroll_2.jpg', 'portrait_elena_2.jpg'],
    ['elena_eval_1.jpg', 'portrait_elena_3.jpg'],
    ['marcus_enroll_1.jpg', 'portrait_marcus_1.jpg'],
    ['marcus_eval_1.jpg', 'portrait_marcus_2.jpg'],
    ['bo_enroll_1.jpg', 'pet_bo_1.jpg'],
    ['bo_eval_1.jpg', 'pet_bo_2.jpg'],
    ['sunny_enroll_1.jpg', 'pet_sunny_1.jpg'],
    ['cat_eval_1.jpg', 'pet_cat_1.jpg'],
    ['buffalo_scene.jpg', 'wildlife_buffalo_1.jpg'],
    ['unknown_person_eval_1.jpg', 'portrait_unnamed_1.jpg'],
    ['unknown_dog_eval_1.jpg', 'pet_unnamed_1.jpg']
  ]
  for (const [src, dst] of copyList) {
    cpSync(join(pdFixtures, src), join(mediaDir, dst))
  }
  // Exact duplicate pair for Duplicate Review
  cpSync(join(pdFixtures, 'buffalo_scene.jpg'), join(mediaDir, 'wildlife_buffalo_copy.jpg'))
  // Near-duplicate for Similar/Burst Review
  await sharp(join(pdFixtures, 'buffalo_scene.jpg'))
    .modulate({ brightness: 1.03 })
    .jpeg({ quality: 88 })
    .toFile(join(mediaDir, 'wildlife_buffalo_burst.jpg'))

  // Valid PDF & DOCX documents
  writeFileSync(
    join(mediaDir, 'park_field_notes.pdf'),
    buildSimplePdf('Park Field Notes 2025', [
      'Observation of bison and wildlife near the north meadow.',
      'Sunny afternoon hike with clear trails and picnic area open.',
      'Reference ID: PARK-2025-01.'
    ])
  )
  writeFileSync(
    join(mediaDir, 'family_warranty_summary.docx'),
    buildSimpleDocx('Home Warranty Summary', [
      'Appliance coverage active through December 2027.',
      'Annual vet checkup reminder for family dog.',
      'Keep original receipt copy stored safely.'
    ])
  )
  writeFileSync(
    join(mediaDir, 'trip_checklist.pdf'),
    buildSimplePdf('Road Trip Checklist', [
      'Camera battery charger, hiking boots, water bottles, rain jackets.',
      'National park pass renewal receipt attached.'
    ])
  )

  // Playable MP4 video + deliberately corrupted MP4 for video recovery screen
  const vidPath = join(mediaDir, 'meadow_clip.mp4')
  const r = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=15:duration=4',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      vidPath
    ],
    { stdio: 'pipe' }
  )
  if (r.status !== 0) {
    throw new Error(`FFmpeg failed generating meadow_clip.mp4: ${String(r.stderr).slice(0, 300)}`)
  }
  // Truncated/damaged MP4 copy for VideoRecoverySection visibility
  const validBuf = readFileSync(vidPath)
  writeFileSync(
    join(mediaDir, 'damaged_clip.mp4'),
    validBuf.subarray(0, Math.floor(validBuf.length * 0.45))
  )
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
    await sleep(200)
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

async function launchApp(profileDir, mediaDir, extraEnv = {}) {
  const port = await freePort()
  const cleanEnv = { ...process.env, ...extraEnv }
  delete cleanEnv.PV_FFMPEG_PATH
  delete cleanEnv.PV_FFPROBE_PATH
  cleanEnv.PATH = ''
  cleanEnv.PV_TEST_MODE = '1'
  cleanEnv.PV_TEST_ROOT = sandboxRoot
  if (mediaDir) cleanEnv.PV_TEST_SELECT_ROOTS = mediaDir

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
  await setViewport(cdp, BASELINE.w, BASELINE.h, BASELINE.scale)
  const end = Date.now() + 25_000
  while (Date.now() < end) {
    const ready = await evalVal(
      cdp,
      'Boolean(window.api && document.querySelector("#root") && document.querySelector("#root").children.length > 0)'
    )
    if (ready) break
    await sleep(200)
  }
  await sleep(350)
  return {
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

async function evalVal(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  return r.result?.value
}

async function setViewport(cdp, pixelW, pixelH, scale) {
  const cssW = Math.round(pixelW / scale)
  const cssH = Math.round(pixelH / scale)
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: cssW,
    height: cssH,
    deviceScaleFactor: scale,
    mobile: false
  })
  await sleep(120)
}

async function setTheme(cdp, theme) {
  await evalVal(
    cdp,
    `(() => {
      localStorage.setItem('pv.appearance.theme', ${JSON.stringify(theme)});
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
      return document.documentElement.getAttribute('data-theme');
    })()`
  )
  await sleep(120)
}

async function waitForSelector(cdp, selector, timeoutMs = 12_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const ok = await evalVal(cdp, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
    if (ok) return true
    await sleep(80)
  }
  return false
}

async function click(cdp, selector) {
  const ok = await evalVal(
    cdp,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`
  )
  if (!ok) throw new Error(`Selector not found to click: ${selector}`)
  await sleep(160)
}

async function capturePng(cdp, outPath) {
  mkdirSync(join(outPath, '..'), { recursive: true })
  const res = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const buf = Buffer.from(res.data, 'base64')
  writeFileSync(outPath, buf)
  return buf
}

async function isBlankImage(buf) {
  const { data, info } = await sharp(buf).resize(64, 36).raw().toBuffer({ resolveWithObject: true })
  let sum = 0
  let sumSq = 0
  const n = data.length
  for (let i = 0; i < n; i += info.channels) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
    sum += lum
    sumSq += lum * lum
  }
  const px = n / info.channels
  const mean = sum / px
  const variance = sumSq / px - mean * mean
  return variance < 2.0
}

async function inspectDom(cdp, screenId, checkTechTerms) {
  return await evalVal(
    cdp,
    `(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const issues = [];
      const docEl = document.documentElement;
      if (docEl.scrollWidth > docEl.clientWidth + 2) {
        issues.push({ type: 'horizontal_overflow', severity: 'medium', detail: 'scrollWidth ' + docEl.scrollWidth + ' > clientWidth ' + docEl.clientWidth });
      }
      const vis = (el) => {
        let cur = el.parentElement;
        let child = el;
        while (cur) {
          if (cur.tagName === 'DETAILS' && !cur.hasAttribute('open')) {
            if (child.tagName !== 'SUMMARY') return false;
          }
          child = cur;
          cur = cur.parentElement;
        }
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      // Off-screen or clipped dialogs / menus
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="menu"], .modal, [data-testid="app-menu"]')].filter(vis);
      for (const d of dialogs) {
        const r = d.getBoundingClientRect();
        if (r.right > vw + 4 || r.left < -4 || r.bottom > vh + 4 || r.top < -4) {
          issues.push({ type: 'dialog_or_menu_offscreen', severity: 'high', detail: (d.getAttribute('data-testid') || d.className) + ' rect=(' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.right) + ',' + Math.round(r.bottom) + ') vp=(' + vw + 'x' + vh + ')' });
        }
        if (r.width > vw + 4 || r.height > vh + 4) {
          issues.push({ type: 'dialog_exceeds_viewport', severity: 'high', detail: (d.getAttribute('data-testid') || d.className) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + ' > ' + vw + 'x' + vh });
        }
      }
      // Interactive controls: small targets, missing accessible name, off-screen buttons
      const controls = [...document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea')].filter(vis);
      let smallTargets = 0;
      const smallSamples = [];
      let unlabeled = 0;
      const unlabeledSamples = [];
      let offscreenBtns = 0;
      const offscreenSamples = [];
      const rects = [];
      for (const el of controls) {
        const r = el.getBoundingClientRect();
        // Skip hidden off-screen scroll-container children gently if ancestor clips vertically
        const inVpY = r.bottom > 0 && r.top < vh;
        const inVpX = r.right > 0 && r.left < vw;
        if (r.width < 24 || r.height < 24) {
          smallTargets++;
          if (smallSamples.length < 4) smallSamples.push((el.getAttribute('data-testid') || el.tagName) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
        const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.innerText || '').trim();
        const hasFor = el.id && document.querySelector('label[for="' + el.id + '"]');
        if (!label && !hasFor && !el.closest('label')) {
          unlabeled++;
          if (unlabeledSamples.length < 4) unlabeledSamples.push((el.getAttribute('data-testid') || el.tagName) + ':' + (el.className || '').toString().slice(0,28));
        }
        if (inVpY && (r.right > vw + 6 || r.left < -6) && el.closest('header, nav, [role="dialog"], [role="menu"]')) {
          offscreenBtns++;
          if (offscreenSamples.length < 4) offscreenSamples.push((el.getAttribute('data-testid') || label.slice(0,20)) + ' x=' + Math.round(r.left) + '..' + Math.round(r.right));
        }
        if (inVpX && inVpY && r.width >= 16 && r.height >= 16 && el.tagName === 'BUTTON') {
          rects.push({ r, el });
        }
      }
      if (smallTargets > 0) {
        issues.push({ type: 'small_target', severity: 'low', detail: smallTargets + ' targets <24px: ' + smallSamples.join(', ') });
      }
      if (unlabeled > 0) {
        issues.push({ type: 'missing_accessible_name', severity: 'medium', detail: unlabeled + ' unlabeled: ' + unlabeledSamples.join(', ') });
      }
      if (offscreenBtns > 0) {
        issues.push({ type: 'clipped_control', severity: 'high', detail: offscreenBtns + ' clipped: ' + offscreenSamples.join(', ') });
      }
      // Overlap check: scope to active modal/menu overlay when open (prevents occluded backdrop
      // false positives) and ignore intentional tile-corner floating action buttons (e.g. favorite
      // star layered over the photo tile open button inside the same card).
      const activeOverlay = [...document.querySelectorAll('[role="dialog"], [role="menu"], [data-testid="photos-original-modal"], [data-testid="people-guided-naming-modal"], [data-testid="life-story-slideshow-modal"], [data-testid="app-menu"]')].filter(vis).pop() || null;
      const scopedRects = activeOverlay ? rects.filter((item) => activeOverlay.contains(item.el)) : rects;
      const sameTileOverlay = (a, b) => {
        const cardA = a.closest('.photo-card, .home-media-card, .favorite-card, .collection-photo-card, .unified-photo-card');
        if (cardA && cardA === b.closest('.photo-card, .home-media-card, .favorite-card, .collection-photo-card, .unified-photo-card')) {
          const aId = a.getAttribute('data-testid') || '';
          const bId = b.getAttribute('data-testid') || '';
          if (/-(fav|toggle|menu|details|checkbox)/.test(aId) || /-(fav|toggle|menu|details|checkbox)/.test(bId)) return true;
        }
        // Home / Favorites floating heart button shares the same parent tile wrapper
        if (a.classList.contains('home-media-fav-btn') || b.classList.contains('home-media-fav-btn')) {
          return a.parentElement && a.parentElement === b.parentElement;
        }
        return false;
      };
      let overlaps = 0;
      const overlapSamples = [];
      for (let i = 0; i < Math.min(scopedRects.length, 60); i++) {
        for (let j = i + 1; j < Math.min(scopedRects.length, 60); j++) {
          const a = scopedRects[i], b = scopedRects[j];
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          if (sameTileOverlay(a.el, b.el)) continue;
          if (Boolean(a.el.closest('header, .app-header')) !== Boolean(b.el.closest('header, .app-header'))) continue;
          const ix = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
          const iy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
          if (ix > 4 && iy > 4) {
            overlaps++;
            if (overlapSamples.length < 3) {
              overlapSamples.push((a.el.getAttribute('data-testid') || a.el.innerText.slice(0,12)) + ' <-> ' + (b.el.getAttribute('data-testid') || b.el.innerText.slice(0,12)));
            }
          }
        }
      }
      if (overlaps > 0) {
        issues.push({ type: 'overlapping_controls', severity: 'high', detail: overlaps + ' overlaps: ' + overlapSamples.join(', ') });
      }
      // Text truncation check (ellipsis or horizontal clipping on headings/buttons/labels)
      let truncated = 0;
      const truncSamples = [];
      for (const el of [...document.querySelectorAll('h1,h2,h3,button,label,.sidebar-nav-item,.documents-row-title')].filter(vis)) {
        const s = getComputedStyle(el);
        if (el.scrollWidth > el.clientWidth + 3 && (s.overflowX === 'hidden' || s.textOverflow === 'ellipsis')) {
          truncated++;
          if (truncSamples.length < 4) truncSamples.push((el.innerText || '').trim().slice(0, 32));
        }
      }
      if (truncated > 0) {
        issues.push({ type: 'text_truncation', severity: 'low', detail: truncated + ' truncated: ' + truncSamples.join(' | ') });
      }
      // Sampled WCAG contrast check
      const parseRgb = (str) => {
        const m = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
        if (!m) return null;
        return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
      };
      const lum = (c) => {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
      };
      const effBg = (el) => {
        let cur = el;
        while (cur) {
          const c = parseRgb(getComputedStyle(cur).backgroundColor);
          if (c && c.a > 0.85) return c;
          cur = cur.parentElement;
        }
        return document.documentElement.getAttribute('data-theme') === 'dark'
          ? { r: 15, g: 23, b: 42, a: 1 }
          : { r: 255, g: 255, b: 255, a: 1 };
      };
      let lowContrast = 0;
      const lcSamples = [];
      const textEls = [...document.querySelectorAll('h1,h2,h3,p,button,label,span,a')].filter(vis).slice(0, 120);
      for (const el of textEls) {
        const txt = (el.childNodes.length === 1 && el.childNodes[0].nodeType === 3) ? el.textContent.trim() : '';
        if (!txt) continue;
        const s = getComputedStyle(el);
        const fg = parseRgb(s.color);
        if (!fg || fg.a < 0.7) continue;
        const bg = effBg(el);
        const l1 = lum(fg), l2 = lum(bg);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        const px = parseFloat(s.fontSize) || 14;
        const isLarge = px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700);
        const minRatio = isLarge ? 3.0 : 4.5;
        if (ratio < minRatio) {
          lowContrast++;
          if (lcSamples.length < 3) lcSamples.push('"' + txt.slice(0,24) + '" ' + ratio.toFixed(2) + ':1');
        }
      }
      if (lowContrast > 0) {
        issues.push({ type: 'low_contrast', severity: 'medium', detail: lowContrast + ' nodes below WCAG AA: ' + lcSamples.join(', ') });
      }
      const visibleText = ${checkTechTerms ? 'document.body.innerText || ""' : '""'};
      return { screenId: ${JSON.stringify(screenId)}, vw, vh, issues, visibleText };
    })()`
  )
}

function scanTechTerms(text) {
  const hits = []
  for (const { term, re } of TECH_TERMS) {
    re.lastIndex = 0
    const matches = text.match(re)
    if (matches && matches.length > 0) {
      hits.push({ term, count: matches.length })
    }
  }
  return hits
}

async function runMatrixForScreen({
  cdp,
  screenId,
  title,
  readySelector,
  isPrimary,
  results,
  seenHashes
}) {
  const ready = await waitForSelector(cdp, readySelector, 10_000)
  if (!ready) {
    results.blocked.push({
      id: screenId,
      title,
      reason: `readySelector not visible: ${readySelector}`
    })
    console.log(`[visual] SKIP/BLOCKED ${screenId} (${readySelector})`)
    return
  }
  results.reached.push({ id: screenId, title })

  const cellsToRun = isPrimary
    ? VIEWPORTS.flatMap((vp) =>
        SCALES.flatMap((scale) => THEMES.map((theme) => ({ ...vp, scale, theme })))
      )
    : THEMES.map((theme) => ({ ...BASELINE, theme }))

  for (const cell of cellsToRun) {
    const isBaseline =
      cell.w === BASELINE.w && cell.h === BASELINE.h && cell.scale === BASELINE.scale
    await setViewport(cdp, cell.w, cell.h, cell.scale)
    await setTheme(cdp, cell.theme)
    const dom = await inspectDom(cdp, screenId, isBaseline && cell.theme === 'light')
    const termHits = isBaseline && cell.theme === 'light' ? scanTechTerms(dom.visibleText) : []
    if (termHits.length > 0) {
      dom.issues.push({
        type: 'technical_terminology',
        severity: 'medium',
        detail: termHits.map((h) => `${h.term} (${h.count})`).join(', ')
      })
    }

    const cellKey = `${cell.theme}-${cell.w}x${cell.h}@${Math.round(cell.scale * 100)}`
    const needsShot =
      isBaseline ||
      (isPrimary &&
        dom.issues.some((i) =>
          [
            'horizontal_overflow',
            'dialog_or_menu_offscreen',
            'dialog_exceeds_viewport',
            'clipped_control',
            'overlapping_controls'
          ].includes(i.type)
        ) &&
        results.extraShotsPerScreen[screenId] !== undefined &&
        results.extraShotsPerScreen[screenId] < 2)

    let shotRelPath = null
    if (needsShot) {
      const fullPath = join(screenshotsRoot, screenId, `${cellKey}.png`)
      const buf = await capturePng(cdp, fullPath)
      const h = sha256(buf)
      const blank = await isBlankImage(buf)
      if (blank) {
        dom.issues.push({ type: 'blank_screenshot', severity: 'high', detail: cellKey })
      }
      if (seenHashes.has(h) && seenHashes.get(h) !== `${screenId}/${cellKey}`) {
        dom.issues.push({
          type: 'duplicate_screenshot',
          severity: 'medium',
          detail: `identical to ${seenHashes.get(h)}`
        })
      } else {
        seenHashes.set(h, `${screenId}/${cellKey}`)
      }
      shotRelPath = `screenshots/${screenId}/${cellKey}.png`
      results.screenshotCount += 1
      if (!isBaseline) {
        results.extraShotsPerScreen[screenId] = (results.extraShotsPerScreen[screenId] || 0) + 1
      }
    }

    results.matrix.push({
      screenId,
      title,
      viewport: `${cell.w}x${cell.h}`,
      scale: `${Math.round(cell.scale * 100)}%`,
      theme: cell.theme,
      issueCount: dom.issues.length,
      screenshot: shotRelPath
    })
    for (const iss of dom.issues) {
      results.findings.push({
        screenId,
        title,
        viewport: `${cell.w}x${cell.h}`,
        scale: `${Math.round(cell.scale * 100)}%`,
        theme: cell.theme,
        ...iss,
        screenshot: shotRelPath
      })
    }
  }
  await setViewport(cdp, BASELINE.w, BASELINE.h, BASELINE.scale)
  await setTheme(cdp, 'light')
  console.log(`[visual] OK ${screenId} (${cellsToRun.length} cells)`)
}

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing packaged app: ${exe}`)
  if (!existsSync(ffmpegBin)) throw new Error(`Missing packaged ffmpeg: ${ffmpegBin}`)
  if (!existsSync(pdFixtures)) throw new Error(`Missing fixtures: ${pdFixtures}`)

  rmSync(sandboxRoot, { recursive: true, force: true })
  rmSync(evidenceRoot, { recursive: true, force: true })
  mkdirSync(screenshotsRoot, { recursive: true })

  const freshProfile = join(sandboxRoot, 'fresh-profile')
  const popProfile = join(sandboxRoot, 'pop-profile')
  const mediaDir = join(sandboxRoot, 'media')
  const vaultDir = join(sandboxRoot, 'vault')
  const backupDir = join(sandboxRoot, 'backup-repo')
  mkdirSync(freshProfile, { recursive: true })
  mkdirSync(popProfile, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  console.log('[visual] Generating approved nonpersonal fixtures...')
  await generateFixtures(mediaDir)
  cpSync(join(freshModels, 'people-models'), join(popProfile, 'people-models'), { recursive: true })
  cpSync(join(freshModels, 'semantic-models'), join(popProfile, 'semantic-models'), {
    recursive: true
  })
  cpSync(join(freshModels, 'models', 'doc-semantic'), join(popProfile, 'models', 'doc-semantic'), {
    recursive: true
  })
  cpSync(join(freshModels, 'models', 'ocr'), join(popProfile, 'models', 'ocr'), { recursive: true })

  const results = {
    startedAt: new Date().toISOString(),
    appExe: exe,
    baseline: `${BASELINE.w}x${BASELINE.h}@${Math.round(BASELINE.scale * 100)}%`,
    reached: [],
    blocked: [],
    notPresent: [
      {
        id: 'storage-screen',
        title: 'Storage management screen',
        reason:
          'No dedicated Storage screen exists; only backup size summary inside Backup & Restore.'
      },
      {
        id: 'about-screen',
        title: 'About screen',
        reason: 'No dedicated About screen exists; app version appears only in the sidebar footer.'
      },
      {
        id: 'updates-banner',
        title: 'Update banner / sidebar update control',
        reason: 'Hidden in TEST MODE (updatesDisabled: true).'
      }
    ],
    matrix: [],
    findings: [],
    screenshotCount: 0,
    extraShotsPerScreen: {},
    rendererErrors: []
  }
  const seenHashes = new Map()

  const capture = async (cdp, screenId, title, readySelector, isPrimary = false) => {
    results.extraShotsPerScreen[screenId] = results.extraShotsPerScreen[screenId] || 0
    await runMatrixForScreen({
      cdp,
      screenId,
      title,
      readySelector,
      isPrimary,
      results,
      seenHashes
    })
  }

  // ===== SESSION 1: Fresh Profile (Onboarding + Empty states) =====
  console.log('[visual] Session 1: Fresh profile')
  const freshApp = await launchApp(freshProfile, mediaDir, {
    PV_DISABLE_AUTO_METADATA: '1',
    PV_DISABLE_AUTO_SEMANTIC_INDEX: '1',
    PV_DISABLE_AUTO_PEOPLE_INDEX: '1',
    PV_DISABLE_AUTO_DOCUMENT_PROCESSING: '1'
  })
  try {
    await capture(
      freshApp.cdp,
      'onboarding-welcome',
      'Onboarding — Welcome',
      '[data-testid="onboarding-add-btn"]',
      true
    )
    await click(freshApp.cdp, '[data-testid="onboarding-add-btn"]')
    await capture(
      freshApp.cdp,
      'onboarding-folders',
      'Onboarding — Folders',
      '[data-testid="onboarding-pick-folder-btn"]',
      false
    )
    await click(freshApp.cdp, '[data-testid="onboarding-back-btn"]')
    await waitForSelector(freshApp.cdp, '[data-testid="onboarding-explore-first-btn"]', 4000)
    await click(freshApp.cdp, '[data-testid="onboarding-explore-first-btn"]')
    await sleep(300)
    await click(freshApp.cdp, '[data-testid="nav-home"]')
    await sleep(200)
    await capture(
      freshApp.cdp,
      'home-empty',
      'Home (empty state)',
      '[data-testid="home-empty-restore-btn"], [data-testid="home-panel"]',
      true
    )
    await click(freshApp.cdp, '[data-testid="nav-photos"]')
    await capture(
      freshApp.cdp,
      'photos-empty',
      'Photos (empty state)',
      '.empty-state-card, [data-testid="photos-empty-notice"], [data-testid="media-filter-all"]',
      false
    )
    await click(freshApp.cdp, '[data-testid="nav-favorites"]')
    await capture(
      freshApp.cdp,
      'favorites-empty',
      'Favorites (empty state)',
      '.empty-state-card, [data-testid="favorites-empty-state"]',
      false
    )
    await click(freshApp.cdp, '[data-testid="nav-collections"]')
    await capture(
      freshApp.cdp,
      'collections-empty',
      'Albums (empty state)',
      '.empty-state-card, [data-testid="collections-empty-state"]',
      false
    )
    await click(freshApp.cdp, '[data-testid="nav-documents"]')
    await capture(
      freshApp.cdp,
      'documents-empty',
      'Documents (empty state)',
      '.empty-state-card, [data-testid="documents-total-count"]',
      false
    )
    results.rendererErrors.push(...freshApp.cdp.errors.map((e) => `fresh: ${e}`))
  } finally {
    await freshApp.stop()
  }

  // ===== SESSION 2: Populated Profile (All primary screens, dialogs, wizards) =====
  console.log('[visual] Session 2: Populated profile')
  const popApp = await launchApp(popProfile, mediaDir, {
    PV_DISABLE_AUTO_METADATA: '1',
    PV_DISABLE_AUTO_SEMANTIC_INDEX: '1',
    PV_DISABLE_AUTO_PEOPLE_INDEX: '1',
    PV_DISABLE_AUTO_DOCUMENT_PROCESSING: '1'
  })
  try {
    // Skip onboarding
    await evalVal(
      popApp.cdp,
      `document.querySelector('[data-testid="onboarding-explore-first-btn"]')?.click()`
    )
    await sleep(300)

    // Seed library via real preload APIs
    console.log('[visual] Seeding populated library...')
    await evalVal(popApp.cdp, `window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] })`)
    const scanDeadline = Date.now() + 60_000
    while (Date.now() < scanDeadline) {
      const p = await evalVal(popApp.cdp, `window.api.getPhotosPage({ limit: 5, offset: 0 })`)
      const d = await evalVal(popApp.cdp, `window.api.getDocumentsPage({ limit: 5, offset: 0 })`)
      if ((p?.totalCount ?? 0) >= 14 && (d?.totalCount ?? 0) >= 3) break
      await sleep(300)
    }

    // Initialize vault and import
    await evalVal(
      popApp.cdp,
      `(async () => {
        const v = await window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Visual Audit Vault' });
        await window.api.startImport({ vaultId: v.vault.vaultId, selection: 'all_unimported' });
        const end = Date.now() + 60000;
        while (Date.now() < end) {
          const st = await window.api.getLatestImportJob();
          if (st && ['completed','failed','cancelled'].includes(st.status)) break;
          await new Promise(r => setTimeout(r, 300));
        }
        return true;
      })()`
    )

    // Extract & classify docs, run people indexing, create favorite, collection, named/unnamed identities
    const seedInfo = await evalVal(
      popApp.cdp,
      `(async () => {
        const errors = [];
        try { await window.api.startDocumentExtraction({ scope: 'all' }); } catch (e) { errors.push('docExtract:' + String(e)); }
        try { await window.api.startDocumentClassification({ scope: 'all' }); } catch (e) { errors.push('docClassify:' + String(e)); }
        try {
          await window.api.startPeopleIndexing({ scopeMode: 'all' });
          const peEnd = Date.now() + 60000;
          while (Date.now() < peEnd) {
            const st = await window.api.getPeopleIndexProgress?.();
            if (!st || st.status !== 'running') break;
            await new Promise(r => setTimeout(r, 400));
          }
        } catch (e) { errors.push('peopleIdx:' + String(e)); }
        let photo = null, playableVid = null, damagedVid = null;
        try {
          const p = await window.api.getPhotosPage({ limit: 40, offset: 0 });
          photo = p.items.find(x => x.fileName === 'portrait_elena_1.jpg') || p.items.find(x => x.mediaKind !== 'video') || null;
          playableVid = p.items.find(x => x.fileName === 'meadow_clip.mp4') || null;
          damagedVid = p.items.find(x => x.fileName === 'damaged_clip.mp4') || null;
        } catch (e) { errors.push('getPhotos:' + String(e)); }
        if (photo) {
          try { await window.api.setPhotoFavorite({ fileLocationId: photo.id, isFavorite: true }); } catch (e) { errors.push('fav:' + String(e)); }
        }
        try {
          const col = await window.api.createCollection({ name: 'Family Memories' });
          const cid = col?.collection?.id;
          const rev = col?.collection?.revision;
          if (cid && rev && photo) {
            await window.api.addCollectionMember({ collectionId: cid, fileLocationId: photo.id, expectedRevision: rev });
          }
        } catch (e) { errors.push('col:' + String(e)); }
        let namedId = null, identitiesCount = 0, busterId = null;
        try {
          const existingIds = await window.api.listIdentities({ includeHidden: false });
          identitiesCount = (existingIds.items || []).length;
          namedId = (existingIds.items || []).find(i => i.isNamed)?.id || null;
          if (!namedId) {
            const created = await window.api.createIdentity({ kind: 'person', displayName: 'Elena' });
            namedId = created?.identity?.id || null;
          }
          const created2 = await window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Buster' });
          busterId = created2?.identity?.id || null;
        } catch (e) { errors.push('identities:' + String(e)); }
        let backupDestId = null;
        try {
          const dest = await window.api.configureBackupDestination({
            name: 'Audit Local Backup',
            kind: 'local_fs',
            targetPath: ${JSON.stringify(backupDir)},
            createDirectory: true,
            encryptionMode: 'aes-256-gcm-v1'
          });
          backupDestId = dest?.id || null;
          if (dest?.id) {
            const bj = await window.api.startBackup({ destinationId: dest.id, recoverySecret: 'audit-visual-key-123' });
            if (bj?.id) {
              const bend = Date.now() + 45000;
              while (Date.now() < bend) {
                const s = await window.api.getBackupJob(bj.id);
                if (s && ['completed','failed','cancelled'].includes(s.status)) break;
                await new Promise(r => setTimeout(r, 300));
              }
            }
          }
        } catch (e) { errors.push('backup:' + String(e)); }
        return {
          photoId: photo?.id || null,
          playableVidId: playableVid?.id || null,
          damagedVidId: damagedVid?.id || null,
          namedId,
          busterId,
          identitiesCount,
          backupDestId,
          errors
        };
      })()`
    )
    console.log('[visual] Seed complete:', JSON.stringify(seedInfo))

    // Wait briefly for documents/thumbnails to settle
    await sleep(600)

    // 0. Open Home so Scan Completion Card (if shown right after scan) is visible and dismissed cleanly
    await click(popApp.cdp, '[data-testid="nav-home"]')
    await sleep(300)
    if (await waitForSelector(popApp.cdp, '[data-testid="scan-completion-card"]', 2500)) {
      await capture(
        popApp.cdp,
        'scan-completion-card',
        'Scan Completion Card',
        '[data-testid="scan-completion-card"]',
        false
      )
      await click(popApp.cdp, '[data-testid="scan-continue-to-library-btn"]')
      await sleep(300)
    }

    // 1. Home (populated view)
    await capture(
      popApp.cdp,
      'home',
      'Home (populated landing)',
      '[data-testid="home-panel"]',
      true
    )

    // 2. Header App Menu
    await click(popApp.cdp, '[data-testid="app-menu-btn"]')
    await capture(popApp.cdp, 'app-menu', 'Header App Menu', '[data-testid="app-menu"]', false)
    await click(popApp.cdp, '[data-testid="app-menu-btn"]')

    // 3. People & Pets
    await click(popApp.cdp, '[data-testid="nav-people"]')
    await capture(
      popApp.cdp,
      'people-and-pets',
      'People & Pets',
      '[data-testid="people-cards-grid"], [data-testid="people-intro-card"]',
      true
    )

    // Guided naming modal (if available)
    if (await waitForSelector(popApp.cdp, '[data-testid="people-start-naming-btn"]', 2000)) {
      await click(popApp.cdp, '[data-testid="people-start-naming-btn"]')
      await capture(
        popApp.cdp,
        'people-guided-naming',
        'Guided Naming Modal',
        '[data-testid="people-guided-naming-modal"]',
        false
      )
      await evalVal(
        popApp.cdp,
        `document.querySelector('[data-testid="people-guided-naming-done-btn"], [data-testid="people-guided-naming-modal"] button[aria-label*="Close"]')?.click()`
      )
      await sleep(150)
    } else {
      results.blocked.push({
        id: 'people-guided-naming',
        title: 'Guided Naming Modal',
        reason: 'No unnamed identities left to start guided naming.'
      })
    }

    // Identity detail + Life Story + Slideshow + Then & Now
    if (await waitForSelector(popApp.cdp, '.people-card-btn', 2500)) {
      await click(popApp.cdp, '.people-card-btn')
      await capture(
        popApp.cdp,
        'identity-detail',
        'Identity Detail View',
        '[data-testid="people-detail-view"]',
        true
      )
      if (await waitForSelector(popApp.cdp, '[data-testid="people-life-story-toggle-btn"]', 1500)) {
        await click(popApp.cdp, '[data-testid="people-life-story-toggle-btn"]')
        await capture(
          popApp.cdp,
          'life-story-timeline',
          'Life Story — Timeline',
          '[data-testid="life-story-panel"]',
          false
        )
        if (await waitForSelector(popApp.cdp, '[data-testid="life-story-tab-milestones"]', 1000)) {
          await click(popApp.cdp, '[data-testid="life-story-tab-milestones"]')
          await capture(
            popApp.cdp,
            'life-story-milestones',
            'Life Story — Milestones',
            '[data-testid="life-story-panel"]',
            false
          )
        }
        if (await waitForSelector(popApp.cdp, '[data-testid="life-story-tab-then-now"]', 1000)) {
          await click(popApp.cdp, '[data-testid="life-story-tab-then-now"]')
          await capture(
            popApp.cdp,
            'then-and-now',
            'Then and Now',
            '[data-testid="then-now-view"], [data-testid="then-now-empty"], [data-testid="then-now-single"]',
            false
          )
        }
        if (
          await waitForSelector(popApp.cdp, '[data-testid="life-story-play-slideshow-btn"]', 1000)
        ) {
          await click(popApp.cdp, '[data-testid="life-story-play-slideshow-btn"]')
          await capture(
            popApp.cdp,
            'watch-them-grow',
            'Watch Them Grow Slideshow',
            '[data-testid="life-story-slideshow-modal"]',
            false
          )
          await evalVal(
            popApp.cdp,
            `document.querySelector('[data-testid="slideshow-close-btn"]')?.click()`
          )
        }
      }
      await evalVal(
        popApp.cdp,
        `document.querySelector('[data-testid="people-back-btn"]')?.click()`
      )
    }

    // 4. Photos gallery + filter panel + Photo viewer + Video viewer + Video recovery
    await click(popApp.cdp, '[data-testid="nav-photos"]')
    await capture(
      popApp.cdp,
      'photos-gallery',
      'Photos Gallery',
      '[data-testid="media-filter-all"]',
      true
    )

    if (await waitForSelector(popApp.cdp, '[data-testid="photos-toggle-metadata-filters"]', 1500)) {
      await click(popApp.cdp, '[data-testid="photos-toggle-metadata-filters"]')
      await capture(
        popApp.cdp,
        'photos-filters',
        'Photos Metadata Filters',
        '[data-testid="photo-metadata-filter-panel"]',
        false
      )
      await click(popApp.cdp, '[data-testid="photos-toggle-metadata-filters"]')
    }

    if (
      seedInfo?.photoId &&
      (await waitForSelector(
        popApp.cdp,
        `[data-testid="photo-open-btn-${seedInfo.photoId}"]`,
        2000
      ))
    ) {
      await click(popApp.cdp, `[data-testid="photo-open-btn-${seedInfo.photoId}"]`)
      await capture(
        popApp.cdp,
        'photo-viewer',
        'Photograph Viewer',
        '[data-testid="photos-original-modal"]',
        true
      )
      await click(popApp.cdp, '[data-testid="photos-original-close-btn"]')
    }

    if (seedInfo?.playableVidId) {
      await click(popApp.cdp, '[data-testid="media-filter-video"]')
      await sleep(300)
      if (
        await waitForSelector(
          popApp.cdp,
          `[data-testid="photo-open-btn-${seedInfo.playableVidId}"]`,
          2000
        )
      ) {
        await click(popApp.cdp, `[data-testid="photo-open-btn-${seedInfo.playableVidId}"]`)
        await capture(
          popApp.cdp,
          'video-viewer',
          'Video Viewer',
          '[data-testid="media-viewer-video"]',
          false
        )
        await click(popApp.cdp, '[data-testid="photos-original-close-btn"]')
      }
      if (
        seedInfo?.damagedVidId &&
        (await waitForSelector(
          popApp.cdp,
          `[data-testid="photo-open-btn-${seedInfo.damagedVidId}"]`,
          2000
        ))
      ) {
        await click(popApp.cdp, `[data-testid="photo-open-btn-${seedInfo.damagedVidId}"]`)
        await capture(
          popApp.cdp,
          'video-recovery',
          'Video Recovery',
          '[data-testid="video-recovery-section"], [data-testid="photos-original-modal"]',
          false
        )
        await click(popApp.cdp, '[data-testid="photos-original-close-btn"]')
      }
      await click(popApp.cdp, '[data-testid="media-filter-all"]')
    }

    // 5. Documents (list + preview detail)
    await click(popApp.cdp, '[data-testid="nav-documents"]')
    await capture(
      popApp.cdp,
      'documents',
      'Documents',
      '[data-testid="documents-total-count"]',
      true
    )
    if (await waitForSelector(popApp.cdp, '.documents-row-btn', 2000)) {
      await click(popApp.cdp, '.documents-row-btn')
      await capture(
        popApp.cdp,
        'document-preview',
        'Document Detail Preview',
        '[data-testid="document-detail-filename"]',
        false
      )
    }

    // 6. Unified Search (mixed results + filters + no results)
    await click(popApp.cdp, '[data-testid="nav-home"]')
    await evalVal(
      popApp.cdp,
      `(async () => {
        const input = document.querySelector('[data-testid="home-search-input"]');
        const submit = document.querySelector('[data-testid="home-search-submit-btn"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'buffalo');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const end = Date.now() + 2000;
        while (submit?.disabled && Date.now() < end) await new Promise(r => setTimeout(r, 15));
        submit?.click();
      })()`
    )
    await sleep(900)
    await capture(
      popApp.cdp,
      'unified-search-results',
      'Unified Search — Results',
      '[data-testid="unified-search-panel"]',
      true
    )
    if (
      await waitForSelector(
        popApp.cdp,
        '[data-testid="unified-filters-disclosure"] > summary',
        1500
      )
    ) {
      await click(popApp.cdp, '[data-testid="unified-filters-disclosure"] > summary')
      await sleep(250)
      await capture(
        popApp.cdp,
        'unified-search-filters',
        'Unified Search — Filters',
        '[data-testid="unified-filters-disclosure"][open]',
        false
      )
    }
    // Clear active search so HomePanel + home-search-input render cleanly for the empty-results query
    await evalVal(
      popApp.cdp,
      `document.querySelector('[data-testid="unified-search-clear-btn"], [data-testid="home-search-clear-btn"]')?.click()`
    )
    await sleep(300)
    await click(popApp.cdp, '[data-testid="nav-home"]')
    await waitForSelector(popApp.cdp, '[data-testid="home-search-input"]', 3000)
    await evalVal(
      popApp.cdp,
      `(async () => {
        const input = document.querySelector('[data-testid="home-search-input"]');
        const submit = document.querySelector('[data-testid="home-search-submit-btn"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'zzqxjnonexistent9999');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const end = Date.now() + 2000;
        while (submit?.disabled && Date.now() < end) await new Promise(r => setTimeout(r, 15));
        submit?.click();
      })()`
    )
    await waitForSelector(
      popApp.cdp,
      '[data-testid="unified-empty-results"], [data-testid="unified-search-heading"]',
      12000
    )
    await sleep(300)
    await capture(
      popApp.cdp,
      'unified-search-empty',
      'Unified Search — No Results',
      '[data-testid="unified-empty-results"], [data-testid="unified-search-heading"]',
      false
    )

    // 7. Favorites & Collections (Albums) + confirmation dialog
    await click(popApp.cdp, '[data-testid="nav-favorites"]')
    await capture(popApp.cdp, 'favorites', 'Favorites', '[data-testid="favorites-panel"]', false)
    await click(popApp.cdp, '[data-testid="nav-collections"]')
    await capture(
      popApp.cdp,
      'collections',
      'Albums (Collections)',
      '[data-testid="collections-panel"]',
      false
    )

    // 8. All Files, Duplicate review, Similar review
    // Navigate directly from an active search to verify App.tsx clears search and shows All Files!
    await click(popApp.cdp, '[data-testid="app-menu-btn"]')
    await waitForSelector(popApp.cdp, '[data-testid="menu-browse-all-files"]', 3000)
    await click(popApp.cdp, '[data-testid="menu-browse-all-files"]')
    await capture(
      popApp.cdp,
      'all-files',
      'All Files Library',
      '[data-testid="all-items-library-view"]',
      false
    )

    await click(popApp.cdp, '[data-testid="app-menu-btn"]')
    await waitForSelector(popApp.cdp, '[data-testid="menu-review-duplicates"]', 3000)
    await click(popApp.cdp, '[data-testid="menu-review-duplicates"]')
    await capture(
      popApp.cdp,
      'duplicate-review',
      'Duplicate Review (Exact)',
      '[data-testid="review-duplicates-view"]',
      false
    )

    await click(popApp.cdp, '[data-testid="duplicate-section-burst-tab"]')
    await capture(
      popApp.cdp,
      'similar-review',
      'Similar / Burst Review',
      '[data-testid="burst-similarity-panel"], [data-testid="review-duplicates-view"]',
      false
    )

    // 9. Settings — all 6 categories + Remove-source confirmation + Advanced sub-panels
    await click(popApp.cdp, '[data-testid="nav-settings"]')
    for (const [cat, label] of [
      ['general', 'Settings — General'],
      ['library', 'Settings — Photos and documents'],
      ['search', 'Settings — Search and recognition'],
      ['backup', 'Settings — Backup and restore'],
      ['privacy', 'Settings — Privacy'],
      ['advanced', 'Settings — Advanced']
    ]) {
      await click(popApp.cdp, `[data-testid="settings-cat-${cat}"]`)
      await capture(
        popApp.cdp,
        `settings-${cat}`,
        label,
        `[data-testid="settings-panel"]`,
        cat === 'general'
      )
    }
    await click(popApp.cdp, '[data-testid="settings-cat-library"]')
    if (await waitForSelector(popApp.cdp, '[data-testid^="settings-remove-source-"]', 1500)) {
      await click(popApp.cdp, '[data-testid^="settings-remove-source-"]')
      await capture(
        popApp.cdp,
        'confirm-remove-source',
        'Confirmation — Remove Source Folder',
        '[data-testid^="settings-confirm-remove-source-"]',
        false
      )
      await evalVal(
        popApp.cdp,
        `Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Cancel')?.click()`
      )
      await sleep(150)
    }
    await click(popApp.cdp, '[data-testid="settings-cat-advanced"]')
    if (
      await waitForSelector(popApp.cdp, '[data-testid="settings-open-semantic-index-btn"]', 1500)
    ) {
      await click(popApp.cdp, '[data-testid="settings-open-semantic-index-btn"]')
      await capture(
        popApp.cdp,
        'semantic-index-panel',
        'Semantic Index Panel (Advanced)',
        '[data-testid="semantic-index-panel"]',
        false
      )
    }
    if (
      await waitForSelector(popApp.cdp, '[data-testid="settings-open-doc-maintenance-btn"]', 1500)
    ) {
      await click(popApp.cdp, '[data-testid="settings-open-doc-maintenance-btn"]')
      await capture(
        popApp.cdp,
        'doc-maintenance-panel',
        'Document Maintenance Panel (Advanced)',
        '[data-testid="document-maintenance-panel"]',
        false
      )
    }

    // 10. Backup & Restore + Simulated Drive + Recovery Key + Guided Restore Wizard
    await click(popApp.cdp, '[data-testid="settings-cat-backup"]')
    await click(popApp.cdp, '[data-testid="settings-open-backup-btn"]')
    await capture(
      popApp.cdp,
      'backup-overview',
      'Backup & Restore — Overview',
      '[data-testid="backup-restore-panel"]',
      true
    )

    if (await waitForSelector(popApp.cdp, '[data-testid="backup-choice-google-drive"]', 1500)) {
      await click(popApp.cdp, '[data-testid="backup-choice-google-drive"]')
      await capture(
        popApp.cdp,
        'backup-google-drive-test-mode',
        'Backup — Simulated Google Drive (TEST MODE)',
        '[data-testid="backup-restore-panel"]',
        false
      )
    }
    if (await waitForSelector(popApp.cdp, '[data-testid="backup-choice-usb"]', 1500)) {
      await click(popApp.cdp, '[data-testid="backup-choice-usb"]')
      await capture(
        popApp.cdp,
        'backup-usb-choice',
        'Backup — USB Drive Choice',
        '[data-testid="backup-restore-panel"]',
        false
      )
    }
    if (await waitForSelector(popApp.cdp, '[data-testid="backup-generate-key-btn"]', 1500)) {
      await capture(
        popApp.cdp,
        'backup-recovery-key',
        'Recovery Key Setup Card',
        '[data-testid="backup-recovery-key-setup"]',
        false
      )
    }

    if (await waitForSelector(popApp.cdp, '[data-testid="open-guided-restore-btn"]', 2000)) {
      await click(popApp.cdp, '[data-testid="open-guided-restore-btn"]')
      await capture(
        popApp.cdp,
        'restore-wizard-find',
        'Restore Wizard — Find Backup',
        '[data-testid="restore-step-find"]',
        true
      )
      if (await waitForSelector(popApp.cdp, '[data-testid^="restore-pick-dest-"]', 2000)) {
        await click(popApp.cdp, '[data-testid^="restore-pick-dest-"]')
        await sleep(500)
        await capture(
          popApp.cdp,
          'restore-wizard-pick-point',
          'Restore Wizard — Pick Recovery Point',
          '[data-testid="restore-step-pick-point"], [data-testid="restore-step-connect"]',
          false
        )
        if (
          await waitForSelector(popApp.cdp, '[data-testid="restore-continue-to-key-btn"]', 2000)
        ) {
          await click(popApp.cdp, '[data-testid="restore-continue-to-key-btn"]')
          await capture(
            popApp.cdp,
            'restore-wizard-key',
            'Restore Wizard — Recovery Key Entry',
            '[data-testid="restore-step-key"]',
            false
          )
        }
      }
    }

    results.rendererErrors.push(...popApp.cdp.errors.map((e) => `pop: ${e}`))
  } finally {
    await popApp.stop()
  }

  results.finishedAt = new Date().toISOString()

  // Write JSON artifacts
  writeFileSync(join(evidenceRoot, 'findings.json'), JSON.stringify(results.findings, null, 2))
  writeFileSync(join(evidenceRoot, 'matrix.json'), JSON.stringify(results, null, 2))

  // Group counts
  const byType = {}
  const bySeverity = {}
  for (const f of results.findings) {
    byType[f.type] = (byType[f.type] || 0) + 1
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1
  }

  const coverageMd = [
    '# Visual Inventory Coverage (A5)',
    '',
    `- App: \`${exe}\``,
    `- Baseline: ${results.baseline}`,
    `- Matrix: ${VIEWPORTS.map((v) => `${v.w}x${v.h}`).join(', ')} × ${SCALES.map((s) => `${s * 100}%`).join(', ')} × ${THEMES.join('/')}`,
    `- Screens reached: ${results.reached.length}`,
    `- Screens blocked/skipped: ${results.blocked.length}`,
    `- Not present / hidden in TEST MODE: ${results.notPresent.length}`,
    `- Matrix cells evaluated: ${results.matrix.length}`,
    `- Screenshots captured: ${results.screenshotCount}`,
    `- Findings total: ${results.findings.length} (${
      Object.entries(bySeverity)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ') || 'none'
    })`,
    `- Renderer exceptions: ${results.rendererErrors.length}`,
    '',
    '## Findings by Type',
    '',
    '| Type | Count |',
    '| --- | ---: |',
    ...Object.entries(byType)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '## Reached Screens',
    '',
    ...results.reached.map((s) => `- \`${s.id}\` — ${s.title}`),
    '',
    '## Blocked / Skipped',
    '',
    ...(results.blocked.length
      ? results.blocked.map((s) => `- \`${s.id}\` — ${s.title}: ${s.reason}`)
      : ['- None']),
    '',
    '## Not Present / Hidden in TEST MODE',
    '',
    ...results.notPresent.map((s) => `- \`${s.id}\` — ${s.title}: ${s.reason}`),
    ''
  ].join('\n')
  writeFileSync(join(evidenceRoot, 'coverage.md'), coverageMd)

  // Contact sheet HTML with relative links
  const shotRows = results.matrix.filter((m) => m.screenshot)
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Personal Vault — Visual Inventory Contact Sheet</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 20px; background: #f8fafc; color: #0f172a; }
  h1 { margin-bottom: 4px; } .meta { color: #475569; margin-bottom: 20px; font-size: 14px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; }
  .card img { width: 100%; display: block; border-bottom: 1px solid #e2e8f0; }
  .cap { padding: 10px 12px; font-size: 13px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; margin-left: 6px; }
  .ok { background: #dcfce7; color: #166534; } .warn { background: #fef3c7; color: #92400e; }
</style></head><body>
<h1>Personal Vault — Batch B Visual Inventory</h1>
<div class="meta">${results.reached.length} screens reached · ${results.matrix.length} matrix cells checked · ${results.screenshotCount} screenshots · ${results.findings.length} findings</div>
<div class="grid">
${shotRows
  .map(
    (m) =>
      `<div class="card"><a href="${m.screenshot}" target="_blank"><img src="${m.screenshot}" alt="${m.title} (${m.theme} ${m.viewport}@${m.scale})"></a><div class="cap"><strong>${m.title}</strong><span class="badge ${m.issueCount ? 'warn' : 'ok'}">${m.issueCount ? `${m.issueCount} issue${m.issueCount === 1 ? '' : 's'}` : 'OK'}</span><br>${m.theme} · ${m.viewport} @ ${m.scale} · <code>${m.screenId}</code></div></div>`
  )
  .join('\n')}
</div></body></html>`
  writeFileSync(join(evidenceRoot, 'index.html'), html)

  console.log(
    `[visual] DONE: reached=${results.reached.length} blocked=${results.blocked.length} cells=${results.matrix.length} shots=${results.screenshotCount} findings=${results.findings.length}`
  )
  console.log('[visual] Evidence:', evidenceRoot)
  rmSync(sandboxRoot, { recursive: true, force: true })
  if (results.blocked.length > 0) {
    throw new Error(
      `Visual inventory incomplete — ${results.blocked.length} blocked screen(s): ${results.blocked.map((b) => b.id).join(', ')}`
    )
  }
}

main().catch((err) => {
  console.error('[visual] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
