#!/usr/bin/env node
/**
 * Batch 3 — Step B1: Real Application Usability Audit (BEFORE Changes)
 *
 * Launches the REAL unmodified packaged Electron app:
 *   D:\workspace\pv-audit-integration\dist\win-unpacked\Personal Vault.exe
 * against 16 completely isolated synthetic profiles inside:
 *   D:\workspace\pv-audit-batch3-evidence\temp-profiles\
 *
 * Captures screenshots to:
 *   D:\workspace\pv-audit-batch3-evidence\before\
 *
 * NEVER edits src/, NEVER accesses D:\organizer or any real user directory.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'

const TARGET_UNPACKED_DIR =
  process.env.PV_AUDIT_UNPACKED_DIR || 'D:\\workspace\\pv-audit-integration\\dist\\win-unpacked'
const EXE_PATH = join(TARGET_UNPACKED_DIR, 'Personal Vault.exe')
const EVIDENCE_ROOT = process.env.PV_AUDIT_EVIDENCE_DIR || 'D:\\workspace\\pv-audit-batch3-evidence'
const AUDIT_PHASE = process.env.PV_AUDIT_PHASE === 'after' ? 'after' : 'before'
const SCREENSHOTS_DIR = join(EVIDENCE_ROOT, AUDIT_PHASE)
const PROFILES_ROOT = join(EVIDENCE_ROOT, `temp-profiles-${AUDIT_PHASE}`)
const RESULTS_JSON = join(EVIDENCE_ROOT, `${AUDIT_PHASE}-raw-results.json`)

const BASE_W = 1280
const BASE_H = 800
const NARROW_W = 800
const NARROW_H = 720

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

const JARGON_TERMS = [
  'SHA-256',
  'ONNX',
  'CLIP',
  'BGE',
  'embedding',
  'embeddings',
  'inference',
  'indexing',
  'OCR',
  'semantic',
  'catalog',
  'database',
  'migration',
  'daemon',
  'IPC',
  'ENOSPC',
  'UUID',
  'JSON'
]

function assertExeExists() {
  if (!existsSync(EXE_PATH)) {
    throw new Error(`Packaged executable not found at: ${EXE_PATH}`)
  }
}

function getGitSha(repoDir) {
  const r = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : 'unknown'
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

async function waitForPage(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await r.json()
      const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch {
      // Waiting for CDP endpoint
    }
    await sleep(180)
  }
  throw new Error('Timed out waiting for packaged Electron CDP target')
}

function connectCdp(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl)
    let id = 1
    const pending = new Map()
    const consoleErrors = []
    const runtimeExceptions = []
    let settled = false
    const openTimer = setTimeout(() => {
      if (!settled) {
        settled = true
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        rej(new Error('CDP WebSocket open timeout'))
      }
    }, 15_000)
    ws.onerror = () => {
      if (!settled) {
        settled = true
        clearTimeout(openTimer)
        rej(new Error('CDP WebSocket connection failed'))
      }
    }
    ws.onclose = () => {
      clearTimeout(openTimer)
      for (const { bad } of pending.values()) bad(new Error('CDP WebSocket closed'))
      pending.clear()
    }
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data))
      if (d.id && pending.has(d.id)) {
        const { ok, bad } = pending.get(d.id)
        pending.delete(d.id)
        d.error ? bad(new Error(d.error.message)) : ok(d.result)
      } else if (d.method === 'Runtime.exceptionThrown') {
        runtimeExceptions.push(
          d.params?.exceptionDetails?.exception?.description ||
            d.params?.exceptionDetails?.text ||
            'uncaught exception'
        )
      } else if (d.method === 'Runtime.consoleAPICalled' && d.params?.type === 'error') {
        const msg = (d.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
        consoleErrors.push(msg.slice(0, 300))
      } else if (d.method === 'Log.entryAdded' && d.params?.entry?.level === 'error') {
        consoleErrors.push(`[log] ${String(d.params.entry.text || '').slice(0, 300)}`)
      }
    }
    ws.onopen = () => {
      if (settled) return
      settled = true
      clearTimeout(openTimer)
      res({
        consoleErrors,
        runtimeExceptions,
        send: (method, params = {}, timeoutMs = 45_000) =>
          new Promise((ok, bad) => {
            const msgId = id++
            const timer = setTimeout(() => {
              pending.delete(msgId)
              bad(new Error(`CDP timeout: ${method}`))
            }, timeoutMs)
            pending.set(msgId, {
              ok: (v) => {
                clearTimeout(timer)
                ok(v)
              },
              bad: (e) => {
                clearTimeout(timer)
                bad(e)
              }
            })
            ws.send(JSON.stringify({ id: msgId, method, params }))
          }),
        close: () => ws.close()
      })
    }
  })
}

async function evalVal(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (r.exceptionDetails) {
    throw new Error(
      r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed'
    )
  }
  return r.result?.value
}

async function setViewport(cdp, width, height, scale = 1) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false
  })
  await sleep(160)
}

async function setTheme(cdp, theme) {
  await evalVal(
    cdp,
    `(() => {
      try { localStorage.setItem('pv.appearance.theme', ${JSON.stringify(theme)}); } catch {}
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      return true;
    })()`
  )
  await sleep(180)
}

async function capture(cdp, filename) {
  const fullPath = join(SCREENSHOTS_DIR, filename)
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(fullPath, Buffer.from(data, 'base64'))
  return fullPath
}

async function inspectDom(cdp, label) {
  return await evalVal(
    cdp,
    `(() => {
      const text = (document.body?.innerText || '').trim();
      const buttons = [...document.querySelectorAll('button')].filter(b => {
        const st = getComputedStyle(b);
        return st.display !== 'none' && st.visibility !== 'hidden' && b.offsetParent !== null;
      }).map(b => ({
        text: (b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 60),
        disabled: b.disabled,
        testId: b.getAttribute('data-testid') || null
      }));
      const hOverflow = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth;
      const heading = document.querySelector('h1, h2')?.innerText?.trim() || null;
      const statusText = [...document.querySelectorAll('[role="status"], [role="alert"]')].map(el => (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 140)).filter(Boolean);
      const terms = ${JSON.stringify(JARGON_TERMS)};
      const jargonFound = {};
      for (const t of terms) {
        const re = new RegExp('\\\\b' + t.replace('-', '\\\\-') + '\\\\b', t === t.toUpperCase() ? 'g' : 'gi');
        const m = text.match(re);
        if (m && m.length > 0) jargonFound[t] = m.length;
      }
      return {
        label: ${JSON.stringify(label)},
        viewport: { w: window.innerWidth, h: window.innerHeight },
        horizontalOverflowPx: hOverflow,
        heading,
        statusAlerts: statusText.slice(0, 5),
        enabledButtons: buttons.filter(b => !b.disabled).length,
        disabledButtons: buttons.filter(b => b.disabled).length,
        buttonSample: buttons.slice(0, 14),
        jargonFound,
        textExcerpt: text.replace(/\\s+/g, ' ').slice(0, 600)
      };
    })()`
  )
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return
  spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
    stdio: 'ignore',
    timeout: 8000
  })
}

async function launchProfile({ testRoot, userDataDir, selectRoots = [], extraEnv = {} }) {
  mkdirSync(testRoot, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
  const port = await freePort()
  const env = { ...process.env, ...extraEnv }
  delete env.PV_FFMPEG_PATH
  delete env.PV_FFPROBE_PATH
  env.PV_TEST_MODE = '1'
  env.PV_TEST_ROOT = testRoot
  if (selectRoots.length > 0) {
    env.PV_TEST_SELECT_ROOTS = selectRoots.join(';')
  } else {
    delete env.PV_TEST_SELECT_ROOTS
  }

  const args = [
    '--test-mode',
    `--test-root=${testRoot}`,
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`
  ]
  const child = spawn(EXE_PATH, args, {
    cwd: TARGET_UNPACKED_DIR,
    env,
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true
  })

  let cdp = null
  try {
    const page = await waitForPage(port, 35_000)
    cdp = await connectCdp(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Log.enable')
    await cdp.send('Network.enable')
    await setViewport(cdp, BASE_W, BASE_H, 1)

    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      const ready = await evalVal(
        cdp,
        'Boolean(window.api && document.querySelector("#root") && document.querySelector("#root").children.length > 0)'
      )
      if (ready) break
      await sleep(160)
    }
    await sleep(300)
    return {
      cdp,
      child,
      stop: async () => {
        try {
          cdp?.close()
        } catch {
          // ignore
        }
        killTree(child)
        await sleep(500)
      }
    }
  } catch (err) {
    try {
      cdp?.close()
    } catch {
      // ignore
    }
    killTree(child)
    throw err
  }
}

async function waitForSelector(cdp, selector, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await evalVal(cdp, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)
    if (ok) return true
    await sleep(120)
  }
  return false
}

async function clickTestId(cdp, testId) {
  return await evalVal(
    cdp,
    `(() => {
      const el = document.querySelector(${JSON.stringify(`[data-testid="${testId}"]`)});
      if (!el) return false;
      el.click();
      return true;
    })()`
  )
}

async function clickButtonByText(cdp, textSubstr) {
  return await evalVal(
    cdp,
    `(() => {
      const target = ${JSON.stringify(textSubstr.toLowerCase())};
      const btn = [...document.querySelectorAll('button')].find(b => !b.disabled && (b.innerText || '').toLowerCase().includes(target));
      if (!btn) return false;
      btn.click();
      return true;
    })()`
  )
}

async function setOnboardingCompletedAndReload(cdp, featurePrefs = {}) {
  const prefs = {
    onboardingStatus: 'completed',
    photoSearchEnabled: false,
    peoplePetsEnabled: false,
    documentSearchEnabled: false,
    scannedOcrEnabled: false,
    ...featurePrefs
  }
  await evalVal(
    cdp,
    `(() => {
      localStorage.setItem('pv.consumer.features.v1', JSON.stringify(${JSON.stringify(prefs)}));
      localStorage.setItem('pv.appearance.theme', 'light');
      return true;
    })()`
  )
  await cdp.send('Page.reload', { ignoreCache: true })
  await sleep(600)
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const ready = await evalVal(
      cdp,
      'Boolean(window.api && document.querySelector("[data-testid=\\"nav-home\\"]"))'
    )
    if (ready) break
    await sleep(150)
  }
  await sleep(350)
}

async function renderSyntheticImage(
  filePath,
  { width = 800, height = 600, bg1, bg2, title, subtitle, emoji }
) {
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${bg1}"/>
        <stop offset="100%" stop-color="${bg2}"/>
      </linearGradient>
    </defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${Math.round(width * 0.5)}" cy="${Math.round(height * 0.4)}" r="${Math.round(Math.min(width, height) * 0.22)}" fill="rgba(255,255,255,0.22)"/>
    <circle cx="${Math.round(width * 0.5)}" cy="${Math.round(height * 0.36)}" r="${Math.round(Math.min(width, height) * 0.1)}" fill="rgba(255,255,255,0.75)"/>
    <path d="M ${Math.round(width * 0.34)} ${Math.round(height * 0.6)} Q ${Math.round(width * 0.5)} ${Math.round(height * 0.46)} ${Math.round(width * 0.66)} ${Math.round(height * 0.6)}" fill="rgba(255,255,255,0.55)"/>
    <rect x="0" y="${height - 130}" width="${width}" height="130" fill="rgba(15,23,42,0.45)"/>
    <text x="${Math.round(width * 0.5)}" y="${height - 76}" font-family="Segoe UI, Arial, sans-serif" font-size="38" font-weight="700" fill="#ffffff" text-anchor="middle">${title}</text>
    <text x="${Math.round(width * 0.5)}" y="${height - 34}" font-family="Segoe UI, Arial, sans-serif" font-size="22" fill="rgba(255,255,255,0.9)" text-anchor="middle">${subtitle} ${emoji || ''}</text>
  </svg>`
  await sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toFile(filePath)
}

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
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function buildBlankPdf() {
  return buildSimplePdf('', [])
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

async function generateSyntheticLibrary(mediaDir) {
  const photosDir = join(mediaDir, 'Photos')
  const docsDir = join(mediaDir, 'Documents')
  mkdirSync(photosDir, { recursive: true })
  mkdirSync(docsDir, { recursive: true })

  const specs = [
    {
      name: 'dobby_backyard.jpg',
      bg1: '#f59e0b',
      bg2: '#b45309',
      title: 'Dobby',
      subtitle: 'Backyard Fetch • Synthetic Pet Card'
    },
    {
      name: 'molly_park.jpg',
      bg1: '#eab308',
      bg2: '#ca8a04',
      title: 'Molly',
      subtitle: 'Sunny Park Walk • Synthetic Pet Card'
    },
    {
      name: 'charlotte_couch.jpg',
      bg1: '#a855f7',
      bg2: '#6b21a8',
      title: 'Charlotte',
      subtitle: 'Afternoon Nap • Synthetic Pet Card'
    },
    {
      name: 'pumpkin_window.jpg',
      bg1: '#f97316',
      bg2: '#c2410c',
      title: 'Pumpkin',
      subtitle: 'Morning Window • Synthetic Pet Card'
    },
    {
      name: 'ron_hike.jpg',
      bg1: '#0ea5e9',
      bg2: '#0369a1',
      title: 'Ron',
      subtitle: 'Ridge Trail Hike • Synthetic Portrait'
    },
    {
      name: 'trisha_garden.jpg',
      bg1: '#10b981',
      bg2: '#047857',
      title: 'Trisha',
      subtitle: 'Garden Flowers • Synthetic Portrait'
    },
    {
      name: 'beach_sunset.jpg',
      bg1: '#fb7185',
      bg2: '#f97316',
      title: 'Sunset Beach',
      subtitle: 'Summer Coastline • Synthetic Scene'
    },
    {
      name: 'birthday_cake.jpg',
      bg1: '#ec4899',
      bg2: '#8b5cf6',
      title: 'Birthday Party',
      subtitle: 'Cake and Candles • Synthetic Scene'
    },
    {
      name: 'mountain_lake.jpg',
      bg1: '#38bdf8',
      bg2: '#1e3a8a',
      title: 'Alpine Lake',
      subtitle: 'Weekend Trip • Synthetic Scene'
    },
    {
      name: 'family_picnic.jpg',
      bg1: '#22c55e',
      bg2: '#15803d',
      title: 'Park Picnic',
      subtitle: 'Sunday Afternoon • Synthetic Scene'
    }
  ]
  for (const s of specs) {
    await renderSyntheticImage(join(photosDir, s.name), s)
  }

  writeFileSync(
    join(docsDir, 'Vet_Receipt_2025.pdf'),
    buildSimplePdf('Annual Veterinary Receipt', [
      'Patient: Dobby and Molly',
      'Routine checkup and vaccinations completed on May 14, 2025.',
      'Total paid: $185.00. Keep for household records.'
    ])
  )
  writeFileSync(
    join(docsDir, 'Home_Warranty_Guide.docx'),
    buildSimpleDocx('Home Warranty Coverage', [
      'Appliance protection active through December 2027.',
      'Includes refrigerator, washer, dryer and heating system.'
    ])
  )
  writeFileSync(join(docsDir, 'Scanned_Tax_Form_2024.pdf'), buildBlankPdf())
  writeFileSync(join(docsDir, 'Old_Lease_Scan.pdf'), buildBlankPdf())
  writeFileSync(
    join(docsDir, 'Locked_Bank_Statement.pdf'),
    buildSimplePdf('Protected Statement', ['Simulated locked document placeholder.'])
  )
}

async function generateLargeFolderForSlowScan(dir, count = 450) {
  mkdirSync(dir, { recursive: true })
  const imgBuf = await sharp({
    create: { width: 40, height: 40, channels: 3, background: { r: 80, g: 140, b: 220 } }
  })
    .jpeg({ quality: 60 })
    .toBuffer()
  for (let i = 0; i < count; i++) {
    const sub = join(dir, `batch_${Math.floor(i / 25)}`)
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, `photo_${String(i).padStart(4, '0')}.jpg`), imgBuf)
  }
}

function cloneDir(src, dst) {
  rmSync(dst, { recursive: true, force: true })
  const srcSources = join(src, 'sources')
  const dstSources = join(dst, 'sources')
  const dstUserData = join(dst, 'user-data')
  mkdirSync(dstUserData, { recursive: true })
  if (existsSync(srcSources)) {
    cpSync(srcSources, dstSources, { recursive: true })
  }
  const srcDb = join(src, 'user-data', 'vault-catalog.db')
  const dstDb = join(dstUserData, 'vault-catalog.db')
  if (existsSync(srcDb)) {
    cpSync(srcDb, dstDb)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(srcDb + suffix)) cpSync(srcDb + suffix, dstDb + suffix)
    }
    rewriteDbPaths(dstDb, src, dst)
  }
}

function rewriteDbPaths(dbPath, oldPrefix, newPrefix) {
  const db = new DatabaseSync(dbPath)
  const oldLower = oldPrefix.toLowerCase()
  const newLower = newPrefix.toLowerCase()
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  } catch {
    // ignore
  }
  db.prepare(
    `UPDATE sources SET root_path = replace(root_path, ?, ?), normalized_root_path = replace(normalized_root_path, ?, ?)`
  ).run(oldPrefix, newPrefix, oldLower, newLower)
  db.prepare(
    `UPDATE file_locations SET original_path = replace(original_path, ?, ?), normalized_path = replace(normalized_path, ?, ?)`
  ).run(oldPrefix, newPrefix, oldLower, newLower)
  db.prepare(`UPDATE scan_jobs SET roots_json = replace(roots_json, ?, ?)`).run(
    JSON.stringify(oldPrefix).slice(1, -1),
    JSON.stringify(newPrefix).slice(1, -1)
  )
  db.close()
}

function makeFakeNormalizedEmbedding512() {
  const arr = new Float32Array(512)
  const val = 1 / Math.sqrt(512)
  arr.fill(val)
  return Buffer.from(arr.buffer)
}

function seedPeoplePets(dbPath) {
  const db = new DatabaseSync(dbPath)
  const now = Date.now()
  const files = db
    .prepare(
      `SELECT fl.id AS file_location_id, fl.file_name, d.id AS discovery_observation_id, h.sha256
       FROM file_locations fl
       JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
       LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
       WHERE fl.category = 'photo'`
    )
    .all()
  const byName = new Map(files.map((f) => [f.file_name.toLowerCase(), f]))

  const insertIdentity = db.prepare(
    `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, birth_precision, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, 'unknown', 1, 0, 0, ?, ?)`
  )
  const insertObs = db.prepare(
    `INSERT INTO identity_observations (
       id, file_location_id, discovery_observation_id, content_sha256, content_revision, media_kind,
       subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h, detection_source, detection_confidence,
       quality_score, identity_id, assignment_state, suggested_identity_id, suggestion_score,
       suggestion_margin, suggestion_reason, cluster_id, is_active, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, 'photo', ?, ?, 0.25, 0.15, 0.5, 0.5, 'auto_detector', 0.94, 0.88, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  )

  const profiles = [
    {
      id: 'id-dobby',
      file: 'dobby_backyard.jpg',
      kind: 'pet',
      species: 'dog',
      subject: 'pet',
      name: 'Dobby',
      isNamed: 0,
      state: 'unknown',
      cluster: 'cluster-dobby'
    },
    {
      id: 'id-molly',
      file: 'molly_park.jpg',
      kind: 'pet',
      species: 'dog',
      subject: 'pet',
      name: 'Molly',
      isNamed: 0,
      state: 'unknown',
      cluster: 'cluster-molly'
    },
    {
      id: 'id-charlotte',
      file: 'charlotte_couch.jpg',
      kind: 'pet',
      species: 'cat',
      subject: 'pet',
      name: 'Charlotte',
      isNamed: 1,
      state: 'confirmed',
      cluster: null
    },
    {
      id: 'id-pumpkin',
      file: 'pumpkin_window.jpg',
      kind: 'pet',
      species: 'cat',
      subject: 'pet',
      name: 'Pumpkin',
      isNamed: 0,
      state: 'needs_review',
      cluster: 'cluster-pumpkin'
    },
    {
      id: 'id-ron',
      file: 'ron_hike.jpg',
      kind: 'person',
      species: 'human',
      subject: 'human_face',
      name: 'Ron',
      isNamed: 1,
      state: 'confirmed',
      cluster: null
    },
    {
      id: 'id-trisha',
      file: 'trisha_garden.jpg',
      kind: 'person',
      species: 'human',
      subject: 'human_face',
      name: 'Trisha',
      isNamed: 0,
      state: 'needs_review',
      cluster: 'cluster-trisha'
    }
  ]

  for (const p of profiles) {
    const f = byName.get(p.file)
    if (!f) continue
    insertIdentity.run(
      p.id,
      p.kind,
      p.species,
      p.isNamed ? p.name : null,
      p.isNamed ? p.name.toLowerCase() : null,
      p.isNamed,
      now,
      now
    )
    insertObs.run(
      `obs-${p.id}`,
      f.file_location_id,
      f.discovery_observation_id,
      f.sha256 || null,
      `rev-${f.file_location_id}`,
      p.subject,
      p.species,
      p.id,
      p.state,
      p.state === 'needs_review' ? p.id : null,
      p.state === 'needs_review' ? 0.78 : null,
      p.state === 'needs_review' ? 0.14 : null,
      p.state === 'needs_review' ? 'high_confidence_match' : null,
      p.cluster,
      now,
      now
    )
  }

  db.close()
}

function seedDocumentsExtraction(dbPath, mode = 'mixed') {
  const db = new DatabaseSync(dbPath)
  const now = Date.now()
  const docs = db
    .prepare(
      `SELECT fl.id AS file_location_id, fl.file_name, d.id AS discovery_observation_id, d.byte_size, d.filesystem_mtime_ms, h.sha256
       FROM file_locations fl
       JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
       JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
       WHERE fl.category = 'document'`
    )
    .all()

  const insertExt = db.prepare(
    `INSERT OR REPLACE INTO document_extractions (
       file_location_id, discovery_observation_id, content_sha256, observed_byte_size,
       observed_mtime_ms, content_revision, recipe_version, extraction_status, status_detail,
       extracted_text, extracted_char_count, page_count, truncated, detected_encoding,
       extracted_at_ms, is_current, ocr_candidate_page_count
     ) VALUES (?, ?, ?, ?, ?, ?, 'v1', ?, ?, ?, ?, 1, 0, 'utf-8', ?, 1, ?)`
  )

  for (const d of docs) {
    const lower = d.file_name.toLowerCase()
    let status = 'extracted'
    let detail = null
    let text = 'Annual Veterinary Receipt. Patient: Dobby and Molly. Total paid: $185.00.'
    let ocrPages = 0
    if (mode === 'mixed') {
      if (lower.includes('scanned') || lower.includes('old_lease')) {
        status = 'no_text_ocr_required'
        detail = 'No embedded text found; OCR needed to read this scanned PDF.'
        text = ''
        ocrPages = 1
      } else if (lower.includes('locked')) {
        status = 'password_protected'
        detail = 'Password required to open this document.'
        text = ''
      }
    }
    insertExt.run(
      d.file_location_id,
      d.discovery_observation_id,
      d.sha256,
      d.byte_size,
      d.filesystem_mtime_ms ?? now,
      `rev-${d.file_location_id}`,
      status,
      detail,
      text,
      text.length,
      now,
      ocrPages
    )
  }
  db.close()
}

function seedPartialSemanticEmbeddings(dbPath, modelInfo) {
  const db = new DatabaseSync(dbPath)
  const now = Date.now()
  const photos = db
    .prepare(
      `SELECT fl.id AS file_location_id, fl.original_path, d.id AS discovery_observation_id, d.byte_size, d.filesystem_mtime_ms, h.sha256
       FROM file_locations fl
       JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
       JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
       WHERE fl.category = 'photo'
       ORDER BY fl.id ASC
       LIMIT 3`
    )
    .all()

  const blob = makeFakeNormalizedEmbedding512()
  const stmt = db.prepare(
    `INSERT INTO photo_semantic_embeddings (
       file_location_id, discovery_observation_id, content_sha256, content_revision,
       source_path, observed_byte_size, observed_mtime_ms, model_id, model_commit,
       model_manifest_sha256, preprocessing_version, embedding_dimensions, embedding_blob,
       width, height, created_at_ms, is_current
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 512, ?, 800, 600, ?, 1)`
  )

  for (const p of photos) {
    stmt.run(
      p.file_location_id,
      p.discovery_observation_id,
      p.sha256,
      `rev-${p.file_location_id}`,
      p.original_path,
      p.byte_size,
      p.filesystem_mtime_ms ?? now,
      modelInfo.modelId,
      modelInfo.modelCommit,
      modelInfo.modelManifestSha256,
      modelInfo.preprocessingVersion,
      blob,
      now
    )
  }
  db.close()
}

function seedVerifiedOrFailedBackup(dbPath, backupDir, { mode }) {
  mkdirSync(backupDir, { recursive: true })
  const db = new DatabaseSync(dbPath)
  const now = Date.now()
  const destId = 'dest-local-audit-1'
  const repoId = 'repo-audit-0001'
  const snapId = 'snap-20261228-001'
  const targetPath = mode === 'missing_dest_path' ? join(backupDir, 'unmounted-drive-z') : backupDir

  db.prepare(
    `INSERT OR REPLACE INTO backup_destinations (
       id, name, kind, target_path, encryption_mode, repository_id, is_enabled,
       last_verified_snapshot_id, last_verified_at_ms, created_at_ms, updated_at_ms
     ) VALUES (?, ?, 'local_fs', ?, 'none', ?, 1, ?, ?, ?, ?)`
  ).run(
    destId,
    mode === 'failed' ? 'USB Backup Drive (Full)' : 'External Backup Drive (Audit)',
    targetPath,
    repoId,
    mode === 'verified' ? snapId : null,
    mode === 'verified' ? now - 3600_000 : null,
    now - 86_400_000,
    now
  )

  if (mode === 'verified') {
    db.prepare(
      `INSERT OR REPLACE INTO backup_jobs (
         id, destination_id, snapshot_id, repository_id, status, verification_scope,
         total_object_count, completed_object_count, written_chunk_count, reused_chunk_count,
         total_logical_bytes, total_stored_bytes, transferred_bytes, manifest_sha256,
         created_at_ms, started_at_ms, updated_at_ms, completed_at_ms
       ) VALUES (?, ?, ?, ?, 'completed', 'full_readback', 15, 15, 15, 0, 500000, 500000, 500000, ?, ?, ?, ?, ?)`
    ).run(
      'job-verified-001',
      destId,
      snapId,
      repoId,
      sha256Hex(Buffer.from('verified-manifest')),
      now - 3600_000,
      now - 3600_000,
      now - 3500_000,
      now - 3500_000
    )
    db.prepare(
      `INSERT OR REPLACE INTO backup_snapshot_verifications (destination_id, snapshot_id, repository_id, verified_at_ms)
       VALUES (?, ?, ?, ?)`
    ).run(destId, snapId, repoId, now - 3500_000)
  } else if (mode === 'failed') {
    db.prepare(
      `INSERT OR REPLACE INTO backup_jobs (
         id, destination_id, snapshot_id, repository_id, status,
         total_object_count, completed_object_count, written_chunk_count, reused_chunk_count,
         total_logical_bytes, total_stored_bytes, transferred_bytes,
         error_code, error_message, created_at_ms, started_at_ms, updated_at_ms, completed_at_ms
       ) VALUES (?, ?, ?, ?, 'failed', 15, 6, 6, 0, 500000, 500000, 210000, 'ENOSPC', ?, ?, ?, ?, ?)`
    ).run(
      'job-failed-001',
      destId,
      'snap-20261228-fail',
      repoId,
      'Backup stopped because the destination disk ran out of space (ENOSPC). Free space or choose another drive.',
      now - 1200_000,
      now - 1200_000,
      now - 1100_000,
      now - 1100_000
    )
  }
  db.close()
}

function seedVaultCopiesAndRemoveOriginals(dbPath, vaultDir) {
  mkdirSync(vaultDir, { recursive: true })
  const objectsDir = join(vaultDir, 'objects')
  const manifestsDir = join(vaultDir, 'manifests')
  mkdirSync(objectsDir, { recursive: true })
  mkdirSync(manifestsDir, { recursive: true })

  const db = new DatabaseSync(dbPath)
  const now = Date.now()
  const vaultId = 'vault-audit-isolated-001'
  writeFileSync(
    join(vaultDir, 'vault.json'),
    JSON.stringify(
      {
        formatVersion: 1,
        vaultId,
        vaultName: 'Audit Vault',
        createdAtMs: now,
        appVersion: '0.1.4'
      },
      null,
      2
    )
  )
  db.prepare(
    `INSERT OR REPLACE INTO vaults (vault_id, vault_path, normalized_vault_path, name, created_at_ms, updated_at_ms, is_active)
     VALUES (?, ?, ?, 'Audit Vault', ?, ?, 1)`
  ).run(vaultId, vaultDir, vaultDir.toLowerCase(), now, now)

  const files = db
    .prepare(
      `SELECT fl.id, fl.original_path, fl.file_name, fl.extension, d.byte_size, h.sha256
       FROM file_locations fl
       JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
       JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1`
    )
    .all()

  const insertCopy = db.prepare(
    `INSERT OR REPLACE INTO vault_copies (vault_id, sha256, byte_size, relative_path, manifest_relative_path, verified_at_ms, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )

  let copied = 0
  for (const f of files) {
    if (!existsSync(f.original_path)) continue
    const prefix = f.sha256.slice(0, 2)
    const objRel = join('files', prefix, f.sha256, `payload${f.extension || ''}`)
    const objAbs = join(vaultDir, objRel)
    mkdirSync(join(vaultDir, 'files', prefix, f.sha256), { recursive: true })
    cpSync(f.original_path, objAbs)

    const manRel = join('files', prefix, f.sha256, 'manifest.json')
    const manAbs = join(vaultDir, manRel)
    writeFileSync(
      manAbs,
      JSON.stringify(
        {
          vaultId,
          sha256: f.sha256,
          byteSize: f.byte_size,
          originalFilename: f.file_name,
          originalPath: f.original_path,
          verifiedAtMs: now
        },
        null,
        2
      )
    )
    insertCopy.run(
      vaultId,
      f.sha256,
      f.byte_size,
      objRel.replace(/\\/g, '/'),
      manRel.replace(/\\/g, '/'),
      now,
      now,
      now
    )
    // Remove ONLY the isolated synthetic original copy in temp-profiles!
    unlinkSync(f.original_path)
    copied++
  }
  db.close()
  return copied
}

function recordResult(results, entry) {
  results.profiles.push(entry)
  console.log(`[${entry.id}] ${entry.name} -> ${entry.screenshots.map((s) => s.file).join(', ')}`)
  // Persist progress incrementally so partial runs are never lost
  writeFileSync(RESULTS_JSON, JSON.stringify(results, null, 2), 'utf8')
}

function logStep(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)
}

async function runAudit() {
  assertExeExists()
  rmSync(SCREENSHOTS_DIR, { recursive: true, force: true })
  rmSync(PROFILES_ROOT, { recursive: true, force: true })
  mkdirSync(SCREENSHOTS_DIR, { recursive: true })
  mkdirSync(PROFILES_ROOT, { recursive: true })

  const results = {
    auditedAt: new Date().toISOString(),
    exePath: EXE_PATH,
    integrationGitSha: getGitSha('D:\\workspace\\pv-audit-integration'),
    batch3GitSha: getGitSha('D:\\workspace\\pv-audit-batch3'),
    profiles: []
  }

  // Build shared base synthetic library once
  const baseRoot = join(PROFILES_ROOT, '_base_populated')
  const baseUserData = join(baseRoot, 'user-data')
  const baseMedia = join(baseRoot, 'sources')
  await generateSyntheticLibrary(baseMedia)

  // ── Profile 1: First-time user (fresh Welcome step) ─────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p01-welcome')
    const userDataDir = join(testRoot, 'user-data')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await waitForSelector(sess.cdp, '[data-testid="onboarding-welcome"]')
      await evalVal(sess.cdp, 'window.api.getSemanticModelStatus?.()').catch(() => null)
      const f1 = await capture(sess.cdp, '01-first-time-welcome.png')
      const dom1 = await inspectDom(sess.cdp, 'welcome-1280x800-light')

      await setViewport(sess.cdp, NARROW_W, NARROW_H, 1)
      const f1n = await capture(sess.cdp, '01b-first-time-welcome-narrow-800.png')
      const dom1n = await inspectDom(sess.cdp, 'welcome-800x720-light')

      await setViewport(sess.cdp, BASE_W, BASE_H, 1)
      await setTheme(sess.cdp, 'dark')
      const f1d = await capture(sess.cdp, '01c-first-time-welcome-dark.png')

      recordResult(results, {
        id: 1,
        name: 'First-time user (fresh Welcome step)',
        screenshots: [
          { file: '01-first-time-welcome.png', path: f1, dom: dom1 },
          { file: '01b-first-time-welcome-narrow-800.png', path: f1n, dom: dom1n },
          { file: '01c-first-time-welcome-dark.png', path: f1d }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 2: Empty library (onboarding skipped / 0 sources) ───────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p02-empty')
    const userDataDir = join(testRoot, 'user-data')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await waitForSelector(sess.cdp, '[data-testid="onboarding-explore-first-btn"]')
      await clickTestId(sess.cdp, 'onboarding-explore-first-btn')
      await waitForSelector(sess.cdp, '[data-testid="nav-home"]')
      await sleep(450)
      const f2a = await capture(sess.cdp, '02-empty-library-home.png')
      const dom2a = await inspectDom(sess.cdp, 'empty-home')

      await clickTestId(sess.cdp, 'nav-photos')
      await sleep(400)
      const f2b = await capture(sess.cdp, '02b-empty-library-photos.png')
      const dom2b = await inspectDom(sess.cdp, 'empty-photos')

      recordResult(results, {
        id: 2,
        name: 'Empty library (onboarding skipped / 0 sources)',
        screenshots: [
          { file: '02-empty-library-home.png', path: f2a, dom: dom2a },
          { file: '02b-empty-library-photos.png', path: f2b, dom: dom2b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Populate Base Catalog via real app scan ─────────────────────────────────
  {
    console.log('Building base populated catalog via real app scan...')
    const sess = await launchProfile({
      testRoot: baseRoot,
      userDataDir: baseUserData,
      selectRoots: [baseMedia]
    })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      const startRes = await evalVal(
        sess.cdp,
        `window.api.startScan({ roots: [${JSON.stringify(baseMedia)}] })`
      )
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const st = await evalVal(
          sess.cdp,
          `window.api.getScanStatus?.() || window.api.getActiveScanJob?.() || null`
        ).catch(() => null)
        const count = await evalVal(
          sess.cdp,
          `window.api.getPhotosPage({ offset: 0, limit: 1 }).then(r => r.totalCount)`
        ).catch(() => 0)
        if (count >= 10 && (!st || st.status === 'completed' || st.status === 'idle')) break
        await sleep(300)
      }
      await sleep(600)
      logStep(`Base scan completed: ${JSON.stringify(startRes)}`)
    } finally {
      await sess.stop()
    }
    // Checkpoint WAL cleanly after app exit so cloned DBs are pristine
    const baseDb = new DatabaseSync(join(baseUserData, 'vault-catalog.db'))
    try {
      baseDb.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } catch {
      /* ignore */
    }
    baseDb.close()
  }

  // ── Profile 3: Existing populated library (Home + Photos + dark + narrow) ───
  logStep('Starting Profile 3...')
  {
    const testRoot = join(PROFILES_ROOT, 'p03-populated')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      await sleep(400)
      const defaultLandingHeading = await evalVal(
        sess.cdp,
        `document.querySelector('h1, h2')?.innerText?.trim() || ''`
      )
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(500)
      const f3a = await capture(sess.cdp, '03a-populated-home.png')
      const dom3a = await inspectDom(sess.cdp, 'populated-home')

      await clickTestId(sess.cdp, 'nav-photos')
      await sleep(650)
      const f3b = await capture(sess.cdp, '03b-populated-photos.png')
      const dom3b = await inspectDom(sess.cdp, 'populated-photos')

      await clickTestId(sess.cdp, 'nav-home')
      await sleep(350)
      await setTheme(sess.cdp, 'dark')
      const f3c = await capture(sess.cdp, '03c-populated-home-dark.png')

      await setTheme(sess.cdp, 'light')
      await setViewport(sess.cdp, NARROW_W, NARROW_H, 1)
      await sleep(250)
      const f3d = await capture(sess.cdp, '03d-populated-home-narrow-800.png')
      const dom3d = await inspectDom(sess.cdp, 'populated-home-800')

      recordResult(results, {
        id: 3,
        name: 'Existing populated library (Home + Photos)',
        notes: `defaultLandingHeading=${JSON.stringify(defaultLandingHeading)}`,
        screenshots: [
          { file: '03a-populated-home.png', path: f3a, dom: dom3a },
          { file: '03b-populated-photos.png', path: f3b, dom: dom3b },
          { file: '03c-populated-home-dark.png', path: f3c },
          { file: '03d-populated-home-narrow-800.png', path: f3d, dom: dom3d }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 4 & 5: Active scan progress + Cancelled scan BEFORE discovery ───
  {
    const testRoot = join(PROFILES_ROOT, 'p04-05-scan-onboarding')
    const userDataDir = join(testRoot, 'user-data')
    const bigMedia = join(testRoot, 'big-sources')
    await generateLargeFolderForSlowScan(bigMedia, 500)
    const sess = await launchProfile({ testRoot, userDataDir, selectRoots: [bigMedia] })
    try {
      await waitForSelector(sess.cdp, '[data-testid="onboarding-add-btn"]')
      await clickTestId(sess.cdp, 'onboarding-add-btn')
      await waitForSelector(sess.cdp, '[data-testid="onboarding-folders"]')
      // Add the large synthetic folder via the Select folders button (which uses PV_TEST_SELECT_ROOTS)
      const added = await evalVal(
        sess.cdp,
        `(() => {
          const btn = document.querySelector('[data-testid="onboarding-choose-folders-btn"]') ||
            [...document.querySelectorAll('button')].find(b => /choose|select|add folder/i.test(b.innerText));
          if (!btn) return false;
          btn.click();
          return true;
        })()`
      )
      await sleep(350)
      await clickButtonByText(sess.cdp, 'Continue')
      await waitForSelector(sess.cdp, '[data-testid="onboarding-features"]', 8000)
      await clickTestId(sess.cdp, 'onboarding-skip-features-btn')
      // Immediately capture Profile 4 (active scan)
      await waitForSelector(sess.cdp, '[data-testid="onboarding-preparing"]', 5000)
      await sleep(180)
      const f4a = await capture(sess.cdp, '04a-scanning-onboarding.png')
      const dom4a = await inspectDom(sess.cdp, 'scanning-onboarding')

      // Now click Cancel immediately to test Profile 5 (cancelled before discovery!)
      const cancelledClicked = await clickButtonByText(sess.cdp, 'Cancel')
      await sleep(700)
      const f5 = await capture(sess.cdp, '05-onboarding-cancelled-dead-end.png')
      const dom5 = await inspectDom(sess.cdp, 'onboarding-cancelled-dead-end')

      recordResult(results, {
        id: 4,
        name: 'Library being scanned (active scan progress in onboarding)',
        notes: `addFolderClicked=${added}`,
        screenshots: [{ file: '04a-scanning-onboarding.png', path: f4a, dom: dom4a }],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
      recordResult(results, {
        id: 5,
        name: 'Interrupted / cancelled scan BEFORE discovery (onboarding dead end check)',
        notes: `cancelClicked=${cancelledClicked}`,
        screenshots: [{ file: '05-onboarding-cancelled-dead-end.png', path: f5, dom: dom5 }],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // If Profile 5 happened to discover >0 files before Cancel landed, ALSO capture exact deterministic state
  // by seeding a cancelled scan_job with discovered_count=0? Wait: let's check dom5 first in report!

  // ── Profile 6: Incomplete AI preparation ────────────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p06-incomplete-ai')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp, {
        photoSearchEnabled: true,
        peoplePetsEnabled: true,
        documentSearchEnabled: true,
        scannedOcrEnabled: true
      })
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(500)
      const f6a = await capture(sess.cdp, '06a-incomplete-ai-home.png')
      const dom6a = await inspectDom(sess.cdp, 'incomplete-ai-home')

      await clickTestId(sess.cdp, 'nav-photos')
      await sleep(550)
      const f6b = await capture(sess.cdp, '06b-incomplete-ai-photos.png')
      const dom6b = await inspectDom(sess.cdp, 'incomplete-ai-photos')

      recordResult(results, {
        id: 6,
        name: 'Incomplete AI preparation',
        screenshots: [
          { file: '06a-incomplete-ai-home.png', path: f6a, dom: dom6a },
          { file: '06b-incomplete-ai-photos.png', path: f6b, dom: dom6b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 7: Offline application ──────────────────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p07-offline')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp, {
        photoSearchEnabled: true,
        peoplePetsEnabled: true
      })
      await sess.cdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0
      })
      await clickTestId(sess.cdp, 'nav-people')
      await sleep(450)
      await clickTestId(sess.cdp, 'people-get-started-btn')
      await sleep(900)
      const f7 = await capture(sess.cdp, '07-offline-app.png')
      const dom7 = await inspectDom(sess.cdp, 'offline-people-setup')

      recordResult(results, {
        id: 7,
        name: 'Offline application',
        notes:
          'CDP Network offline emulation enabled before triggering People & Pets setup (main process has no loopback model server either).',
        screenshots: [{ file: '07-offline-app.png', path: f7, dom: dom7 }],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 8: Missing/unavailable original files ───────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p08-missing-originals')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const mediaDir = join(testRoot, 'sources')
    renameSync(mediaDir, join(testRoot, 'sources_moved_offline'))
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(550)
      const f8a = await capture(sess.cdp, '08a-missing-originals-home.png')
      const dom8a = await inspectDom(sess.cdp, 'missing-originals-home')

      await clickTestId(sess.cdp, 'nav-photos')
      await sleep(650)
      const f8b = await capture(sess.cdp, '08b-missing-originals-photos.png')
      const dom8b = await inspectDom(sess.cdp, 'missing-originals-photos')

      recordResult(results, {
        id: 8,
        name: 'Missing/unavailable original files',
        screenshots: [
          { file: '08a-missing-originals-home.png', path: f8a, dom: dom8a },
          { file: '08b-missing-originals-photos.png', path: f8b, dom: dom8b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 9: Vault copies available (with unavailable original) ───────────
  {
    const testRoot = join(PROFILES_ROOT, 'p09-vault-copies')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const dbPath = join(userDataDir, 'vault-catalog.db')
    const vaultDir = join(testRoot, 'vault')
    const copiedCount = seedVaultCopiesAndRemoveOriginals(
      dbPath,
      vaultDir,
      join(testRoot, 'sources')
    )
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(550)
      const f9a = await capture(sess.cdp, '09a-vault-copy-available-home.png')
      const dom9a = await inspectDom(sess.cdp, 'vault-copy-home')

      await clickTestId(sess.cdp, 'nav-photos')
      await sleep(750)
      const f9b = await capture(sess.cdp, '09b-vault-copy-available-photos.png')
      const dom9b = await inspectDom(sess.cdp, 'vault-copy-photos')

      recordResult(results, {
        id: 9,
        name: 'Vault copies available (with unavailable original)',
        notes: `Seeded ${copiedCount} verified vault copies and removed only isolated temp synthetic originals.`,
        screenshots: [
          { file: '09a-vault-copy-available-home.png', path: f9a, dom: dom9a },
          { file: '09b-vault-copy-available-photos.png', path: f9b, dom: dom9b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 10: Missing backup destination (no backup configured) ───────────
  {
    const testRoot = join(PROFILES_ROOT, 'p10-no-backup')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(400)
      await clickTestId(sess.cdp, 'home-open-backup-btn')
      await sleep(600)
      const f10 = await capture(sess.cdp, '10-missing-backup-destination.png')
      const dom10 = await inspectDom(sess.cdp, 'missing-backup-destination')

      recordResult(results, {
        id: 10,
        name: 'Missing backup destination (no backup configured)',
        screenshots: [{ file: '10-missing-backup-destination.png', path: f10, dom: dom10 }],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 11: Existing verified backup ────────────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p11-verified-backup')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const dbPath = join(userDataDir, 'vault-catalog.db')
    seedVaultCopiesAndRemoveOriginals(dbPath, join(testRoot, 'vault'), join(testRoot, 'sources'))
    seedVerifiedOrFailedBackup(dbPath, join(testRoot, 'backups'), { mode: 'verified' })
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(550)
      const f11a = await capture(sess.cdp, '11a-verified-backup-home.png')
      const dom11a = await inspectDom(sess.cdp, 'verified-backup-home')

      await clickTestId(sess.cdp, 'home-open-backup-btn')
      await sleep(600)
      const f11b = await capture(sess.cdp, '11b-verified-backup-panel.png')
      const dom11b = await inspectDom(sess.cdp, 'verified-backup-panel')

      recordResult(results, {
        id: 11,
        name: 'Existing verified backup',
        screenshots: [
          { file: '11a-verified-backup-home.png', path: f11a, dom: dom11a },
          { file: '11b-verified-backup-panel.png', path: f11b, dom: dom11b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 12: Failed backup ───────────────────────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p12-failed-backup')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const dbPath = join(userDataDir, 'vault-catalog.db')
    seedVerifiedOrFailedBackup(dbPath, join(testRoot, 'backups'), { mode: 'failed' })
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp)
      await clickTestId(sess.cdp, 'nav-home')
      await sleep(550)
      const f12a = await capture(sess.cdp, '12a-failed-backup-home.png')
      const dom12a = await inspectDom(sess.cdp, 'failed-backup-home')

      await clickTestId(sess.cdp, 'activity-indicator-btn')
      await sleep(400)
      const f12c = await capture(sess.cdp, '12c-failed-backup-activity.png')
      const dom12c = await inspectDom(sess.cdp, 'failed-backup-activity')
      await clickTestId(sess.cdp, 'activity-indicator-btn')
      await sleep(250)

      await clickTestId(sess.cdp, 'home-open-backup-btn')
      await sleep(600)
      const f12b = await capture(sess.cdp, '12b-failed-backup-panel.png')
      const dom12b = await inspectDom(sess.cdp, 'failed-backup-panel')

      recordResult(results, {
        id: 12,
        name: 'Failed backup',
        screenshots: [
          { file: '12a-failed-backup-home.png', path: f12a, dom: dom12a },
          { file: '12c-failed-backup-activity.png', path: f12c, dom: dom12c },
          { file: '12b-failed-backup-panel.png', path: f12b, dom: dom12b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 13: Restored library ────────────────────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p13-restored')
    rmSync(testRoot, { recursive: true, force: true })
    const userDataDir = join(testRoot, 'user-data')
    mkdirSync(userDataDir, { recursive: true })
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await waitForSelector(sess.cdp, '[data-testid="onboarding-restore-btn"]')
      await clickTestId(sess.cdp, 'onboarding-restore-btn')
      await sleep(650)
      const f13 = await capture(sess.cdp, '13-restored-library.png')
      const dom13 = await inspectDom(sess.cdp, 'guided-restore-wizard')

      recordResult(results, {
        id: 13,
        name: 'Restored library (Guided Restore entry screen)',
        notes:
          'Captured Guided Restore wizard entry reached from Welcome "Restore from a backup". Profile 9 shows post-restore vault-only viewing when originals are absent.',
        screenshots: [{ file: '13-restored-library.png', path: f13, dom: dom13 }],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 14: People & Pets awaiting naming ───────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p14-people-pets')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    seedPeoplePets(join(userDataDir, 'vault-catalog.db'))
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp, { peoplePetsEnabled: true })
      await clickTestId(sess.cdp, 'nav-people')
      await sleep(750)
      const f14a = await capture(sess.cdp, '14a-people-pets-awaiting-naming.png')
      const dom14a = await inspectDom(sess.cdp, 'people-pets-awaiting-naming')

      await clickButtonByText(sess.cdp, 'Unnamed')
      await sleep(450)
      const f14b = await capture(sess.cdp, '14b-people-pets-unnamed.png')
      const dom14b = await inspectDom(sess.cdp, 'people-pets-unnamed-tab')

      recordResult(results, {
        id: 14,
        name: 'People & Pets awaiting naming (Dobby, Molly, Charlotte, Pumpkin, Ron, Trisha)',
        screenshots: [
          { file: '14a-people-pets-awaiting-naming.png', path: f14a, dom: dom14a },
          { file: '14b-people-pets-unnamed.png', path: f14b, dom: dom14b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 15: Documents requiring OCR / completed documents screen ────────
  {
    const testRoot = join(PROFILES_ROOT, 'p15-documents')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    seedDocumentsExtraction(join(userDataDir, 'vault-catalog.db'), 'mixed')
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp, {
        documentSearchEnabled: true,
        scannedOcrEnabled: false
      })
      await clickTestId(sess.cdp, 'nav-documents')
      await sleep(750)
      const f15a = await capture(sess.cdp, '15a-documents-ocr-needed.png')
      const dom15a = await inspectDom(sess.cdp, 'documents-ocr-needed')

      await setViewport(sess.cdp, NARROW_W, NARROW_H, 1)
      await sleep(250)
      const f15b = await capture(sess.cdp, '15b-documents-narrow-800.png')
      const dom15b = await inspectDom(sess.cdp, 'documents-narrow-800')

      recordResult(results, {
        id: 15,
        name: 'Documents requiring OCR / completed documents screen',
        screenshots: [
          { file: '15a-documents-ocr-needed.png', path: f15a, dom: dom15a },
          { file: '15b-documents-narrow-800.png', path: f15b, dom: dom15b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  // ── Profile 16: Partially searchable library ────────────────────────────────
  {
    const testRoot = join(PROFILES_ROOT, 'p16-partial-search')
    cloneDir(baseRoot, testRoot)
    const userDataDir = join(testRoot, 'user-data')
    const fallbackModel = {
      modelId: 'Xenova/clip-vit-base-patch32',
      modelCommit: 'unknown',
      modelManifestSha256: '0'.repeat(64),
      preprocessingVersion: 'clip-vit-b32-v1'
    }
    const info = fallbackModel
    seedPartialSemanticEmbeddings(join(userDataDir, 'vault-catalog.db'), info)
    const sess = await launchProfile({ testRoot, userDataDir })
    try {
      await setOnboardingCompletedAndReload(sess.cdp, { photoSearchEnabled: true })
      await clickTestId(sess.cdp, 'nav-photos')
      await sleep(700)
      const f16a = await capture(sess.cdp, '16a-partially-searchable-photos.png')
      const dom16a = await inspectDom(sess.cdp, 'partially-searchable-photos')

      // Trigger a search input focus/query to see partial-coverage messaging
      await evalVal(
        sess.cdp,
        `(() => {
          const inp = document.querySelector('input[type="search"], input[placeholder*="Search" i]');
          if (inp) {
            inp.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(inp, 'sunset'); else inp.value = 'sunset';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            inp.closest('form')?.requestSubmit?.();
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            return true;
          }
          return false;
        })()`
      )
      await sleep(700)
      const f16b = await capture(sess.cdp, '16b-partially-searchable-search.png')
      const dom16b = await inspectDom(sess.cdp, 'partially-searchable-search')

      recordResult(results, {
        id: 16,
        name: 'Partially searchable library (3 of 10 photos embedded)',
        notes: `Seeded with modelId=${info.modelId}, commit=${info.modelCommit}`,
        screenshots: [
          { file: '16a-partially-searchable-photos.png', path: f16a, dom: dom16a },
          { file: '16b-partially-searchable-search.png', path: f16b, dom: dom16b }
        ],
        consoleErrors: sess.cdp.consoleErrors,
        runtimeExceptions: sess.cdp.runtimeExceptions
      })
    } finally {
      await sess.stop()
    }
  }

  writeFileSync(RESULTS_JSON, JSON.stringify(results, null, 2), 'utf8')
  console.log(`\nAudit complete! Results written to: ${RESULTS_JSON}`)
}

runAudit().catch((err) => {
  console.error('Audit failed:', err)
  process.exit(1)
})
