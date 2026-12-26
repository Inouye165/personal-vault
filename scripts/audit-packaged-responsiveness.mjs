#!/usr/bin/env node
/**
 * Batch A4 — Packaged Electron Responsiveness Audit
 *
 * Measures actual packaged `Personal Vault.exe` renderer, main-process, and worker
 * responsiveness across idle and active background workloads using disposable
 * nonpersonal fixtures and verified local models in TEST MODE.
 *
 * Outputs outside Git:
 *   D:\workspace\pv-final-evidence\batchA\responsiveness\report.json
 *   D:\workspace\pv-final-evidence\batchA\responsiveness\report.md
 */
import { spawn, spawnSync } from 'node:child_process'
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
const sandboxRoot = join(root, 'temp', 'responsiveness-audit')
const evidenceDir =
  process.env.PV_EVIDENCE_DIR || 'D:\\workspace\\pv-final-evidence\\batchA\\responsiveness'

const IMAGE_COUNT = 90
const PDF_COUNT = 5
const DOCX_COUNT = 5
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

function summarize(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, max: null, mean: null }
  const sum = values.reduce((a, b) => a + b, 0)
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Number(Math.max(...values).toFixed(2)),
    mean: Number((sum / values.length).toFixed(2))
  }
}

function buildSimplePdf(title, bodyLines) {
  const safe = (s) => s.replace(/[()\\]/g, '')
  const lines = [title, ...bodyLines]
    .map((l, i) => `BT /F1 ${i === 0 ? 15 : 11} Tf 60 ${740 - i * 18} Td (${safe(l)}) Tj ET`)
    .join('\n')
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(lines)} >> stream\n${lines}\nendstream endobj\n`,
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

function generateTestVideo(outPath, durationSec, colorHex) {
  const r = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=320x240:rate=15:duration=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `color=c=${colorHex}:s=320x240:d=${durationSec}:r=15`,
      '-filter_complex',
      '[0:v][1:v]blend=all_mode=addition:all_opacity=0.25[v]',
      '-map',
      '[v]',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      outPath
    ],
    { stdio: 'pipe' }
  )
  if (r.status !== 0) {
    throw new Error(`FFmpeg failed generating ${outPath}: ${String(r.stderr).slice(0, 400)}`)
  }
}

async function generateFixtures(mediaDir) {
  mkdirSync(mediaDir, { recursive: true })
  const seeds = [
    'elena_enroll_1.jpg',
    'elena_enroll_2.jpg',
    'marcus_enroll_1.jpg',
    'bo_enroll_1.jpg',
    'sunny_enroll_1.jpg',
    'cat_eval_1.jpg',
    'buffalo_scene.jpg',
    'unknown_dog_eval_1.jpg'
  ].map((f) => join(pdFixtures, f))

  for (let i = 0; i < IMAGE_COUNT; i++) {
    const src = seeds[i % seeds.length]
    const bright = 0.88 + (i % 9) * 0.03
    const hue = (i * 17) % 360
    const out = join(mediaDir, `media_${String(i).padStart(3, '0')}.jpg`)
    await sharp(src)
      .resize(960, 720, { fit: 'cover', position: 'center' })
      .modulate({ brightness: bright, hue })
      .jpeg({ quality: 82 + (i % 6) })
      .toFile(out)
  }

  for (let i = 0; i < PDF_COUNT; i++) {
    const pdf = buildSimplePdf(`Field Observation Report #${i + 1}`, [
      `Recorded in disposable responsiveness test batch ${i + 1}.`,
      `Contains notes about hiking trails, buffalo sightings, family gatherings, and pet training.`,
      `Reference number: REF-RESP-${1000 + i}.`,
      `All personal content excluded; synthetic fixture only.`
    ])
    writeFileSync(join(mediaDir, `report_${String(i + 1).padStart(2, '0')}.pdf`), pdf)
  }

  for (let i = 0; i < DOCX_COUNT; i++) {
    const docx = buildSimpleDocx(`Household Maintenance Log #${i + 1}`, [
      `Warranty notes and annual checkup checklist item ${i + 1}.`,
      `Garage roof inspection completed, garden irrigation timer adjusted, vet visit scheduled.`,
      `Tracking code: DOC-RESP-${2000 + i}.`
    ])
    writeFileSync(join(mediaDir, `notes_${String(i + 1).padStart(2, '0')}.docx`), docx)
  }

  generateTestVideo(join(mediaDir, 'clip_short_01.mp4'), 5, 'blue')
  generateTestVideo(join(mediaDir, 'clip_medium_02.mp4'), 12, 'green')
  generateTestVideo(join(mediaDir, 'clip_long_03.mp4'), 20, 'orange')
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

function sampleProcessTreeRssMB(rootPid) {
  try {
    const ps = `$root=${rootPid}; $all=@($root); $procs=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name; $added=$true; while($added){ $added=$false; foreach($p in $procs){ if(($all -contains $p.ParentProcessId) -and -not ($all -contains $p.ProcessId)){ $all += $p.ProcessId; $added=$true } } }; $sum=($procs | Where-Object { $all -contains $_.ProcessId } | Measure-Object -Property WorkingSetSize -Sum).Sum; $cnt=($procs | Where-Object { $all -contains $_.ProcessId }).Count; "$sum|$cnt"`
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      timeout: 8000
    })
    if (r.status === 0 && r.stdout.trim()) {
      const [bytesStr, countStr] = r.stdout.trim().split('|')
      const bytes = Number(bytesStr) || 0
      return {
        rssMB: Number((bytes / (1024 * 1024)).toFixed(1)),
        processCount: Number(countStr) || 0
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

function sampleGpuUtil() {
  try {
    const r = spawnSync(
      'nvidia-smi',
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader'],
      { encoding: 'utf8', timeout: 3000 }
    )
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split(/\r?\n/)[0]
  } catch {
    /* unavailable */
  }
  return null
}

function sampleCpuPct(rootPid) {
  try {
    const ps = `$root=${rootPid}; $all=@($root); $procs=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId; $added=$true; while($added){ $added=$false; foreach($p in $procs){ if(($all -contains $p.ParentProcessId) -and -not ($all -contains $p.ProcessId)){ $all += $p.ProcessId; $added=$true } } }; $tot=0; foreach($id in $all){ $gp=Get-Process -Id $id -ErrorAction SilentlyContinue; if($gp){ $tot += $gp.CPU } }; [Math]::Round($tot, 2)`
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      timeout: 8000
    })
    if (r.status === 0 && r.stdout.trim()) return Number(r.stdout.trim())
  } catch {
    /* ignore */
  }
  return null
}

async function evalVal(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  return res.result?.value
}

async function installPerfObservers(cdp) {
  await evalVal(
    cdp,
    `(() => {
      if (window.__pvPerfInstalled) return true;
      window.__pvPerfInstalled = true;
      window.__pvLongTasks = [];
      window.__pvFrameGaps = [];
      window.__pvLastRaf = performance.now();
      window.__pvActivePhase = 'startup';
      try {
        const obs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            window.__pvLongTasks.push({ phase: window.__pvActivePhase, start: e.startTime, duration: e.duration });
          }
        });
        obs.observe({ type: 'longtask', buffered: true });
      } catch {}
      const tick = (now) => {
        const gap = now - window.__pvLastRaf;
        window.__pvLastRaf = now;
        if (gap > 20) window.__pvFrameGaps.push({ phase: window.__pvActivePhase, gap });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return true;
    })()`
  )
}

async function setPhase(cdp, name) {
  await evalVal(cdp, `window.__pvActivePhase = ${JSON.stringify(name)}; true`)
}

async function measureNavLatency(cdp, navTestId, readySelector) {
  return await evalVal(
    cdp,
    `(async () => {
      const btn = document.querySelector('[data-testid="${navTestId}"]');
      if (!btn) return null;
      const t0 = performance.now();
      btn.click();
      const end = t0 + 15000;
      while (performance.now() < end) {
        if (document.querySelector(${JSON.stringify(readySelector)})) {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          return performance.now() - t0;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      return null;
    })()`
  )
}

async function measureScrollAndFrames(cdp, steps = 10) {
  return await evalVal(
    cdp,
    `(async () => {
      const scroller =
        document.querySelector('.photos-grid-scroll') ||
        document.querySelector('.content-area') ||
        document.querySelector('main') ||
        document.scrollingElement ||
        document.documentElement;
      const gaps = [];
      let prev = performance.now();
      let running = true;
      const rafLoop = (now) => {
        if (!running) return;
        gaps.push(now - prev);
        prev = now;
        requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);
      const maxScroll = Math.max(400, (scroller.scrollHeight || 1200) - (scroller.clientHeight || 600));
      for (let i = 0; i < ${steps}; i++) {
        scroller.scrollTop = ((i + 1) / ${steps}) * maxScroll;
        await new Promise(r => setTimeout(r, 120));
      }
      scroller.scrollTop = 0;
      await new Promise(r => setTimeout(r, 150));
      running = false;
      const dropped33 = gaps.filter(g => g > 33.4).length;
      const dropped50 = gaps.filter(g => g > 50).length;
      const maxGap = gaps.length ? Math.max(...gaps) : 0;
      return { frames: gaps.length, dropped33, dropped50, maxGapMs: Number(maxGap.toFixed(1)), gaps };
    })()`
  )
}

async function measureSearchLatency(cdp, query) {
  return await evalVal(
    cdp,
    `(async () => {
      const homeBtn = document.querySelector('[data-testid="nav-home"]');
      if (homeBtn) homeBtn.click();
      await new Promise(r => setTimeout(r, 150));
      // Clear any previous search so HomePanel + home-search-input are active
      const clearBtn = document.querySelector('[data-testid="unified-search-clear-btn"], [data-testid="home-search-clear-btn"]');
      if (clearBtn) {
        clearBtn.click();
        await new Promise(r => setTimeout(r, 120));
      }
      const waitInput = performance.now() + 3000;
      while (!document.querySelector('[data-testid="home-search-input"]') && performance.now() < waitInput) {
        await new Promise(r => setTimeout(r, 20));
      }
      const input = document.querySelector('[data-testid="home-search-input"]');
      const submit = document.querySelector('[data-testid="home-search-submit-btn"]');
      if (!input || !submit) return null;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, ${JSON.stringify(query)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const waitEnable = performance.now() + 2000;
      while (submit.disabled && performance.now() < waitEnable) {
        await new Promise(r => setTimeout(r, 10));
      }
      if (submit.disabled) return null;
      const t0 = performance.now();
      submit.click();
      const end = t0 + 15000;
      while (performance.now() < end) {
        const panel = document.querySelector('[data-testid="unified-search-panel"]');
        const hasResults = document.querySelector('[data-testid="unified-photos-grid"], [data-testid="unified-docs-grid"], [data-testid="unified-empty-results"]');
        if (panel && hasResults) {
          await new Promise(r => requestAnimationFrame(r));
          const ms = performance.now() - t0;
          const postClear = document.querySelector('[data-testid="unified-search-clear-btn"]');
          if (postClear) postClear.click();
          return ms;
        }
        await new Promise(r => setTimeout(r, 15));
      }
      return null;
    })()`
  )
}

async function measurePhotoOpenClose(cdp, photoLocId) {
  await measureNavLatency(cdp, 'nav-photos', '[data-testid="media-filter-all"]')
  await sleep(120)
  return await evalVal(
    cdp,
    `(async () => {
      const btn = document.querySelector('[data-testid="photo-open-btn-${photoLocId}"]') ||
        document.querySelector('[data-testid^="photo-open-btn-"]');
      if (!btn) return null;
      const t0 = performance.now();
      btn.click();
      let openedMs = null;
      const end = t0 + 15000;
      while (performance.now() < end) {
        const modal = document.querySelector('[data-testid="photos-original-modal"]');
        const img = modal?.querySelector('img');
        if (modal && (!img || (img.complete && img.naturalWidth > 0))) {
          openedMs = performance.now() - t0;
          break;
        }
        await new Promise(r => setTimeout(r, 15));
      }
      await new Promise(r => setTimeout(r, 150));
      const closeBtn = document.querySelector('[data-testid="photos-original-close-btn"]');
      const tc0 = performance.now();
      if (closeBtn) closeBtn.click();
      let closedMs = null;
      const cend = tc0 + 8000;
      while (performance.now() < cend) {
        if (!document.querySelector('[data-testid="photos-original-modal"]')) {
          closedMs = performance.now() - tc0;
          break;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      return { openMs: openedMs, closeMs: closedMs };
    })()`
  )
}

async function measureVideoOpenAndPlay(cdp, videoLocId) {
  await measureNavLatency(cdp, 'nav-photos', '[data-testid="media-filter-all"]')
  await evalVal(cdp, `document.querySelector('[data-testid="media-filter-video"]')?.click()`)
  await sleep(250)
  return await evalVal(
    cdp,
    `(async () => {
      const btn = document.querySelector('[data-testid="photo-open-btn-${videoLocId}"]') ||
        document.querySelector('[data-testid^="video-card-tile-"]');
      if (!btn) return null;
      const t0 = performance.now();
      btn.click();
      let readyMs = null;
      let startTime = 0;
      let advancedMs = null;
      const end = t0 + 20000;
      while (performance.now() < end) {
        const v = document.querySelector('video[data-testid="media-viewer-video"]');
        if (v && v.readyState >= 2) {
          if (readyMs === null) {
            readyMs = performance.now() - t0;
            startTime = v.currentTime;
            try { await v.play(); } catch {}
          }
          if (v.currentTime > startTime + 0.15) {
            advancedMs = performance.now() - t0;
            break;
          }
        }
        await new Promise(r => setTimeout(r, 25));
      }
      const closeBtn = document.querySelector('[data-testid="photos-original-close-btn"]');
      if (closeBtn) closeBtn.click();
      await new Promise(r => setTimeout(r, 150));
      return { readyMs, advancedMs };
    })()`
  )
}

async function measureDialogOpenClose(cdp) {
  return await evalVal(
    cdp,
    `(async () => {
      const menuBtn = document.querySelector('[data-testid="app-menu-btn"]');
      if (!menuBtn) return null;
      const t0 = performance.now();
      menuBtn.click();
      const end = t0 + 5000;
      let openMs = null;
      while (performance.now() < end) {
        if (document.querySelector('[data-testid="app-menu"]')) {
          openMs = performance.now() - t0;
          break;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      const tc0 = performance.now();
      menuBtn.click();
      let closeMs = null;
      while (performance.now() < tc0 + 5000) {
        if (!document.querySelector('[data-testid="app-menu"]')) {
          closeMs = performance.now() - tc0;
          break;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      return { openMs, closeMs };
    })()`
  )
}

async function measurePhaseProbes(cdp, phaseName, metrics, sampleIds) {
  const startTs = Date.now()
  await setPhase(cdp, phaseName)
  const navTargets = [
    ['nav-photos', '[data-testid="media-filter-all"]'],
    [
      'nav-people',
      '[data-testid="people-cards-grid"], [data-testid="people-intro-card"], [data-testid="people-status-banner"], [data-testid="people-header-subtitle"]'
    ],
    ['nav-documents', '[data-testid="documents-total-count"]'],
    ['nav-settings', '[data-testid="settings-cat-general"]'],
    ['nav-home', '[data-testid="home-panel"]']
  ]
  const navMs = []
  const navByTarget = {}
  for (const [id, ready] of navTargets) {
    const ms = await measureNavLatency(cdp, id, ready)
    navByTarget[id] = typeof ms === 'number' ? Number(ms.toFixed(1)) : null
    if (typeof ms === 'number') navMs.push(ms)
  }
  await measureNavLatency(cdp, 'nav-photos', '[data-testid="media-filter-all"]')
  const scroll = await measureScrollAndFrames(cdp, 8)
  const searchMs = await measureSearchLatency(cdp, 'report')
  const photo = await measurePhotoOpenClose(cdp, sampleIds.photoId)
  const dialog = await measureDialogOpenClose(cdp)
  const endTs = Date.now()
  metrics.phases[phaseName] = {
    startTs,
    endTs,
    navByTarget,
    navSamplesMs: navMs.map((v) => Number(v.toFixed(1))),
    nav: summarize(navMs),
    scroll: {
      frames: scroll?.frames ?? 0,
      dropped33: scroll?.dropped33 ?? 0,
      dropped50: scroll?.dropped50 ?? 0,
      maxGapMs: scroll?.maxGapMs ?? null
    },
    searchMs: typeof searchMs === 'number' ? Number(searchMs.toFixed(1)) : null,
    photoOpenMs: typeof photo?.openMs === 'number' ? Number(photo.openMs.toFixed(1)) : null,
    photoCloseMs: typeof photo?.closeMs === 'number' ? Number(photo.closeMs.toFixed(1)) : null,
    dialogOpenMs: typeof dialog?.openMs === 'number' ? Number(dialog.openMs.toFixed(1)) : null,
    dialogCloseMs: typeof dialog?.closeMs === 'number' ? Number(dialog.closeMs.toFixed(1)) : null
  }
  if (typeof searchMs === 'number') metrics.all.searchMs.push(searchMs)
  metrics.all.navMs.push(...navMs)
  if (typeof photo?.openMs === 'number') metrics.all.photoOpenMs.push(photo.openMs)
  if (typeof photo?.closeMs === 'number') metrics.all.photoCloseMs.push(photo.closeMs)
  if (typeof dialog?.openMs === 'number') metrics.all.dialogOpenMs.push(dialog.openMs)
  if (typeof dialog?.closeMs === 'number') metrics.all.dialogCloseMs.push(dialog.closeMs)
}

async function launchApp(profileDir, mediaDir) {
  const port = await freePort()
  const cleanEnv = { ...process.env }
  delete cleanEnv.PV_FFMPEG_PATH
  delete cleanEnv.PV_FFPROBE_PATH
  cleanEnv.PATH = ''
  cleanEnv.PV_TEST_MODE = '1'
  cleanEnv.PV_TEST_ROOT = sandboxRoot
  cleanEnv.PV_TEST_SELECT_ROOTS = mediaDir
  cleanEnv.PV_TEST_PERF_LOG = '1'
  cleanEnv.PV_DISABLE_AUTO_METADATA = '1'
  cleanEnv.PV_DISABLE_AUTO_SEMANTIC_INDEX = '1'
  cleanEnv.PV_DISABLE_AUTO_PEOPLE_INDEX = '1'
  cleanEnv.PV_DISABLE_AUTO_DOCUMENT_PROCESSING = '1'
  // Intentionally do NOT set PV_DISABLE_AUTO_VIDEO_INDEX: verify real background ONNX worker behavior.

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
    width: 1366,
    height: 768,
    deviceScaleFactor: 1,
    mobile: false
  })
  const end = Date.now() + 25_000
  while (Date.now() < end) {
    const ready = await evalVal(
      cdp,
      'Boolean(window.api && document.querySelector("#root") && document.querySelector("#root").children.length > 0)'
    )
    if (ready) break
    await sleep(200)
  }
  await sleep(400)
  return {
    pid: child.pid,
    cdp,
    stop: async () => {
      try {
        await cdp.send('Page.close', {}, 5000).catch(() => {})
      } catch {
        /* ignore */
      }
      await sleep(800)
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

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing packaged app: ${exe}`)
  if (!existsSync(ffmpegBin)) throw new Error(`Missing packaged ffmpeg: ${ffmpegBin}`)
  if (!existsSync(join(freshModels, 'people-models', 'active', 'dinov2_small', 'model.onnx'))) {
    throw new Error(`Missing verified models in ${freshModels}`)
  }

  rmSync(sandboxRoot, { recursive: true, force: true })
  mkdirSync(evidenceDir, { recursive: true })
  const mediaDir = join(sandboxRoot, 'media')
  const profileDir = join(sandboxRoot, 'profile')
  const vaultDir = join(sandboxRoot, 'vault')
  const backupDir = join(sandboxRoot, 'backup-repo')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  console.log('[resp] Generating disposable nonpersonal fixtures...')
  await generateFixtures(mediaDir)
  cpSync(join(freshModels, 'people-models'), join(profileDir, 'people-models'), { recursive: true })
  cpSync(join(freshModels, 'semantic-models'), join(profileDir, 'semantic-models'), {
    recursive: true
  })
  cpSync(join(freshModels, 'models', 'doc-semantic'), join(profileDir, 'models', 'doc-semantic'), {
    recursive: true
  })
  cpSync(join(freshModels, 'models', 'ocr'), join(profileDir, 'models', 'ocr'), { recursive: true })

  const metrics = {
    startedAt: new Date().toISOString(),
    appExe: exe,
    fixtures: { images: IMAGE_COUNT, pdfs: PDF_COUNT, docx: DOCX_COUNT, videos: 3 },
    phases: {},
    videoPlayback: null,
    cancelLatenciesMs: {},
    all: {
      navMs: [],
      searchMs: [],
      photoOpenMs: [],
      photoCloseMs: [],
      dialogOpenMs: [],
      dialogCloseMs: []
    },
    rendererLongTasks: null,
    mainEventLoop: null,
    memoryAndCpu: { peakRssMB: 0, maxProcessCount: 0, samples: [], gpu: sampleGpuUtil() },
    rendererErrors: []
  }

  const app = await launchApp(profileDir, mediaDir)
  const rssSamples = []
  const rssTimer = setInterval(() => {
    const s = sampleProcessTreeRssMB(app.pid)
    if (s) {
      rssSamples.push(s.rssMB)
      if (s.rssMB > metrics.memoryAndCpu.peakRssMB) metrics.memoryAndCpu.peakRssMB = s.rssMB
      if (s.processCount > metrics.memoryAndCpu.maxProcessCount) {
        metrics.memoryAndCpu.maxProcessCount = s.processCount
      }
    }
  }, 1500)
  const cpuStart = sampleCpuPct(app.pid)
  const wallStart = Date.now()

  try {
    // Dismiss onboarding via real explore button
    await evalVal(
      app.cdp,
      `(() => {
        const b = document.querySelector('[data-testid="onboarding-explore-first-btn"]') ||
          Array.from(document.querySelectorAll('button')).find(x => /skip|explore|not now|close/i.test(x.textContent || ''));
        if (b) b.click();
      })()`
    )
    await sleep(400)
    await installPerfObservers(app.cdp)

    // Phase 1: Scan & Import (measure while running)
    console.log('[resp] Phase: scan + import')
    const scanStart = await evalVal(
      app.cdp,
      `window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] })`
    )
    const scanEnd = Date.now() + 60_000
    while (Date.now() < scanEnd) {
      const p = await evalVal(app.cdp, `window.api.getPhotosPage({ limit: 5, offset: 0 })`)
      const d = await evalVal(app.cdp, `window.api.getDocumentsPage({ limit: 5, offset: 0 })`)
      if ((p?.totalCount ?? 0) >= IMAGE_COUNT + 3 && (d?.totalCount ?? 0) >= PDF_COUNT + DOCX_COUNT)
        break
      await sleep(300)
    }
    void scanStart

    const ids = await evalVal(
      app.cdp,
      `(async () => {
        const p = await window.api.getPhotosPage({ limit: 120, offset: 0 });
        const photo = p.items.find(x => x.mediaKind !== 'video');
        const video = p.items.find(x => x.mediaKind === 'video');
        return { photoId: photo?.id ?? null, videoId: video?.id ?? null, totalPhotos: p.totalCount };
      })()`
    )
    if (!ids?.photoId || !ids?.videoId) {
      throw new Error(`Expected photo & video IDs after scan, got ${JSON.stringify(ids)}`)
    }

    // Reliably wait for ScanCompletionCard OR HomePanel, dismiss ScanCompletionCard through UI,
    // and assert HomePanel is actually mounted before starting responsiveness probes.
    const markEvent = (label) => {
      metrics.events = metrics.events || []
      metrics.events.push({ label, ts: Date.now() })
    }
    markEvent('scanSettled')
    const homeReadyDeadline = Date.now() + 25_000
    let dismissedCard = false
    let homeReady = false
    while (Date.now() < homeReadyDeadline) {
      const cardBtn = await evalVal(
        app.cdp,
        `(() => {
          const b = document.querySelector('[data-testid="scan-continue-to-library-btn"]');
          if (b) { b.click(); return true; }
          return false;
        })()`
      )
      if (cardBtn) {
        dismissedCard = true
        markEvent('scanCardDismissed')
        await sleep(350)
      }
      // People & Pets is now the default landing page; explicitly navigate to Home for the Home probe.
      const onPeople = Boolean(
        await evalVal(
          app.cdp,
          `Boolean(document.querySelector('[data-testid="people-cards-grid"], [data-testid="people-intro-card"], [data-testid="people-empty-state"]'))`
        )
      )
      if (onPeople) {
        await evalVal(
          app.cdp,
          `(() => { const h = document.querySelector('[data-testid="nav-home"]'); if (h) h.click(); return Boolean(h); })()`
        )
        await sleep(250)
      }
      homeReady = Boolean(
        await evalVal(app.cdp, `Boolean(document.querySelector('[data-testid="home-panel"]'))`)
      )
      if (homeReady) break
      await sleep(250)
    }
    metrics.scanCardDismissed = dismissedCard
    if (!homeReady) {
      throw new Error('HomePanel did not become visible after dismissing ScanCompletionCard')
    }
    markEvent('homeReady')
    await sleep(400)

    // Idle baseline after scan settled
    console.log('[resp] Phase: idle')
    await measurePhaseProbes(app.cdp, 'idle', metrics, ids)
    metrics.videoPlayback = await measureVideoOpenAndPlay(app.cdp, ids.videoId)

    // Phase 2: Vault import active
    console.log('[resp] Phase: import')
    const vInit = await evalVal(
      app.cdp,
      `window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Resp Vault' })`
    )
    await evalVal(
      app.cdp,
      `window.api.startImport({ vaultId: ${JSON.stringify(vInit.vault.vaultId)}, selection: 'all_unimported' })`
    )
    await measurePhaseProbes(app.cdp, 'import', metrics, ids)
    const impEnd = Date.now() + 90_000
    while (Date.now() < impEnd) {
      const st = await evalVal(app.cdp, `window.api.getLatestImportJob()`)
      if (st && ['completed', 'failed', 'cancelled'].includes(st.status)) break
      await sleep(300)
    }

    // Phase 3: Thumbnail creation (fresh gallery scroll)
    console.log('[resp] Phase: thumbnails')
    await measureNavLatency(app.cdp, 'nav-photos', '[data-testid="media-filter-all"]')
    await measurePhaseProbes(app.cdp, 'thumbnails', metrics, ids)

    // Phase 4: People recognition (human) + cancel latency
    console.log('[resp] Phase: people_recognition')
    await evalVal(app.cdp, `window.api.startPeopleIndexing({ scopeMode: 'human' })`)
    await sleep(300)
    await measurePhaseProbes(app.cdp, 'people_recognition', metrics, ids)
    const peopleCancelMs = await evalVal(
      app.cdp,
      `(async () => {
        const st = await window.api.getPeopleIndexProgress();
        if (st?.status !== 'running') {
          await window.api.startPeopleIndexing({ scopeMode: 'all' });
          await new Promise(r => setTimeout(r, 250));
        }
        const t0 = performance.now();
        await window.api.cancelPeopleIndexing();
        return performance.now() - t0;
      })()`
    )
    metrics.cancelLatenciesMs.peopleRecognition =
      typeof peopleCancelMs === 'number' ? Number(peopleCancelMs.toFixed(1)) : null
    await sleep(300)

    // Phase 5: Pet recognition
    console.log('[resp] Phase: pet_recognition')
    await evalVal(app.cdp, `window.api.startPeopleIndexing({ scopeMode: 'pet' })`)
    await sleep(300)
    await measurePhaseProbes(app.cdp, 'pet_recognition', metrics, ids)
    await evalVal(app.cdp, `window.api.cancelPeopleIndexing()`).catch(() => {})
    await sleep(300)

    // Phase 6: Document processing
    console.log('[resp] Phase: documents')
    await evalVal(
      app.cdp,
      `(async () => {
        await window.api.startDocumentExtraction({ scope: 'all' });
        await window.api.startDocumentClassification({ scope: 'all' });
        await window.api.startDocumentSemanticIndexing?.({});
      })()`
    ).catch(() => {})
    await sleep(150)
    await measurePhaseProbes(app.cdp, 'documents', metrics, ids)
    await evalVal(app.cdp, `window.api.cancelDocumentExtraction()`).catch(() => {})
    await sleep(300)

    // Phase 7: Video indexing
    console.log('[resp] Phase: video_indexing')
    const vidIdxPromise = evalVal(
      app.cdp,
      `window.api.indexVideoPending({ limit: 10, maxFramesPerVideo: 6 })`
    ).catch(() => null)
    await sleep(200)
    await measurePhaseProbes(app.cdp, 'video_indexing', metrics, ids)
    await vidIdxPromise

    // Phase 8: Background search preparation (semantic photo indexing) + cancel latency
    console.log('[resp] Phase: search_prep')
    await evalVal(app.cdp, `window.api.startSemanticIndexing()`).catch(() => {})
    await sleep(250)
    await measurePhaseProbes(app.cdp, 'search_prep', metrics, ids)
    const semCancelMs = await evalVal(
      app.cdp,
      `(async () => {
        const t0 = performance.now();
        await window.api.cancelSemanticIndexing();
        return performance.now() - t0;
      })()`
    ).catch(() => null)
    metrics.cancelLatenciesMs.semanticIndexing =
      typeof semCancelMs === 'number' ? Number(semCancelMs.toFixed(1)) : null
    await sleep(300)

    // Phase 9: Backup active + cancel latency
    console.log('[resp] Phase: backup')
    const dest = await evalVal(
      app.cdp,
      `window.api.configureBackupDestination({
        name: 'Resp Backup',
        kind: 'local_fs',
        targetPath: ${JSON.stringify(backupDir)},
        createDirectory: true,
        encryptionMode: 'aes-256-gcm-v1'
      })`
    )
    const bkpJob = await evalVal(
      app.cdp,
      `window.api.startBackup({ destinationId: ${JSON.stringify(dest.id)}, recoverySecret: 'resp-audit-key-1234' })`
    )
    await sleep(150)
    await measurePhaseProbes(app.cdp, 'backup', metrics, ids)
    const bkpCancelMs = await evalVal(
      app.cdp,
      `(async () => {
        const t0 = performance.now();
        await window.api.cancelBackup(${JSON.stringify(bkpJob.id)});
        return performance.now() - t0;
      })()`
    ).catch(() => null)
    metrics.cancelLatenciesMs.backup =
      typeof bkpCancelMs === 'number' ? Number(bkpCancelMs.toFixed(1)) : null

    // Collect renderer long tasks
    const longTasks = (await evalVal(app.cdp, `window.__pvLongTasks || []`)) || []
    const byPhase = {}
    for (const lt of longTasks) {
      if (!byPhase[lt.phase]) byPhase[lt.phase] = []
      byPhase[lt.phase].push(lt.duration)
    }
    metrics.rendererLongTasks = {
      totalCount: longTasks.length,
      all: summarize(longTasks.map((x) => x.duration)),
      over200ms: longTasks.filter((x) => x.duration >= 200).length,
      over500ms: longTasks.filter((x) => x.duration >= 500).length,
      byPhase: Object.fromEntries(Object.entries(byPhase).map(([k, v]) => [k, summarize(v)]))
    }
    metrics.rendererErrors = [...app.cdp.errors]
  } finally {
    clearInterval(rssTimer)
    const cpuEnd = sampleCpuPct(app.pid)
    const wallSec = Math.max(1, (Date.now() - wallStart) / 1000)
    metrics.memoryAndCpu.wallSec = Number(wallSec.toFixed(1))
    metrics.memoryAndCpu.rssSamples = rssSamples.length
    if (cpuStart !== null && cpuEnd !== null) {
      metrics.memoryAndCpu.avgCpuPctSingleCore = Number(
        (((cpuEnd - cpuStart) / wallSec) * 100).toFixed(1)
      )
    }
    await app.stop()
  }

  // Read main-process event-loop delay telemetry
  const perfLogPath = join(profileDir, 'main-perf.jsonl')
  if (existsSync(perfLogPath)) {
    const rows = readFileSync(perfLogPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    const peakRow = rows.reduce((best, r) => (r.maxMs > (best?.maxMs ?? -1) ? r : best), null)
    let peakPhase = 'startup/between-phases'
    let peakNearbyEvents = []
    if (peakRow) {
      for (const [pName, pVal] of Object.entries(metrics.phases)) {
        if (peakRow.ts >= pVal.startTs && peakRow.ts <= pVal.endTs + 1500) {
          peakPhase = pName
          break
        }
      }
      peakNearbyEvents = (metrics.events || []).filter((ev) => Math.abs(ev.ts - peakRow.ts) <= 5000)
    }
    metrics.mainEventLoop = {
      sampleCount: rows.length,
      p50OfWindowP95Ms: summarize(rows.map((r) => r.p95Ms)).p50,
      p95OfWindowP95Ms: summarize(rows.map((r) => r.p95Ms)).p95,
      maxSingleDelayMs: Number(Math.max(...rows.map((r) => r.maxMs), 0).toFixed(2)),
      maxSingleDelayPhase: peakPhase,
      maxSingleDelayTs: peakRow ? new Date(peakRow.ts).toISOString() : null,
      peakNearbyEvents,
      topSpikes: [...rows]
        .sort((a, b) => b.maxMs - a.maxMs)
        .slice(0, 5)
        .map((r) => ({
          ts: new Date(r.ts).toISOString(),
          maxMs: r.maxMs,
          p95Ms: r.p95Ms,
          rssMB: r.rssMB
        })),
      windowsOver100ms: rows.filter((r) => r.maxMs >= 100).length,
      mainProcessPeakRssMB: Number(Math.max(...rows.map((r) => r.rssMB), 0).toFixed(1)),
      mainProcessPeakHeapMB: Number(Math.max(...rows.map((r) => r.heapUsedMB), 0).toFixed(1))
    }
  }

  metrics.summary = {
    nav: summarize(metrics.all.navMs),
    search: summarize(metrics.all.searchMs),
    photoOpen: summarize(metrics.all.photoOpenMs),
    photoClose: summarize(metrics.all.photoCloseMs),
    dialogOpen: summarize(metrics.all.dialogOpenMs),
    dialogClose: summarize(metrics.all.dialogCloseMs)
  }
  metrics.finishedAt = new Date().toISOString()

  writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(metrics, null, 2))

  const md = [
    '# Packaged Electron Responsiveness Report (A4)',
    '',
    `- App: \`${metrics.appExe}\``,
    `- Fixtures: ${IMAGE_COUNT} unique JPEGs, ${PDF_COUNT} PDFs, ${DOCX_COUNT} DOCX, 3 MP4 videos`,
    `- Wall time: ${metrics.memoryAndCpu.wallSec} s`,
    `- Process-tree peak RSS: ${metrics.memoryAndCpu.peakRssMB} MB (max ${metrics.memoryAndCpu.maxProcessCount} processes)`,
    `- Avg CPU (single-core %): ${metrics.memoryAndCpu.avgCpuPctSingleCore ?? 'n/a'}`,
    `- GPU: ${metrics.memoryAndCpu.gpu ?? 'unavailable'}`,
    `- Renderer errors: ${metrics.rendererErrors.length}`,
    '',
    '## Overall Interactive Latencies (ms)',
    '',
    '| Operation | Samples | p50 | p95 | max |',
    '| --- | ---: | ---: | ---: | ---: |',
    `| Navigation click -> visible | ${metrics.summary.nav.count} | ${metrics.summary.nav.p50} | ${metrics.summary.nav.p95} | ${metrics.summary.nav.max} |`,
    `| Search submit -> results | ${metrics.summary.search.count} | ${metrics.summary.search.p50} | ${metrics.summary.search.p95} | ${metrics.summary.search.max} |`,
    `| Open photo viewer | ${metrics.summary.photoOpen.count} | ${metrics.summary.photoOpen.p50} | ${metrics.summary.photoOpen.p95} | ${metrics.summary.photoOpen.max} |`,
    `| Close photo viewer | ${metrics.summary.photoClose.count} | ${metrics.summary.photoClose.p50} | ${metrics.summary.photoClose.p95} | ${metrics.summary.photoClose.max} |`,
    `| Open app menu dialog | ${metrics.summary.dialogOpen.count} | ${metrics.summary.dialogOpen.p50} | ${metrics.summary.dialogOpen.p95} | ${metrics.summary.dialogOpen.max} |`,
    `| Close app menu dialog | ${metrics.summary.dialogClose.count} | ${metrics.summary.dialogClose.p50} | ${metrics.summary.dialogClose.p95} | ${metrics.summary.dialogClose.max} |`,
    '',
    `## Video Playback`,
    '',
    `- Ready (\`readyState >= 2\`): ${metrics.videoPlayback?.readyMs?.toFixed(1) ?? 'n/a'} ms`,
    `- Time advancing (>0.15s): ${metrics.videoPlayback?.advancedMs?.toFixed(1) ?? 'n/a'} ms`,
    '',
    `## Cancel Acknowledgements`,
    '',
    `- People recognition cancel: ${metrics.cancelLatenciesMs.peopleRecognition ?? 'n/a'} ms`,
    `- Semantic indexing cancel: ${metrics.cancelLatenciesMs.semanticIndexing ?? 'n/a'} ms`,
    `- Backup cancel: ${metrics.cancelLatenciesMs.backup ?? 'n/a'} ms`,
    '',
    '## Main-Process vs Renderer Separation',
    '',
    `- Main-process event-loop delay (${metrics.mainEventLoop?.sampleCount ?? 0} 1s windows): median-of-window-p95 = ${metrics.mainEventLoop?.p50OfWindowP95Ms ?? 'n/a'} ms, p95-of-window-p95 = ${metrics.mainEventLoop?.p95OfWindowP95Ms ?? 'n/a'} ms, max single = ${metrics.mainEventLoop?.maxSingleDelayMs ?? 'n/a'} ms (phase: ${metrics.mainEventLoop?.maxSingleDelayPhase ?? 'n/a'}, windows >=100ms: ${metrics.mainEventLoop?.windowsOver100ms ?? 0})`,
    `- Main-process peak RSS / heap: ${metrics.mainEventLoop?.mainProcessPeakRssMB ?? 'n/a'} MB / ${metrics.mainEventLoop?.mainProcessPeakHeapMB ?? 'n/a'} MB`,
    `- Renderer long tasks: ${metrics.rendererLongTasks?.totalCount ?? 0} total (p50=${metrics.rendererLongTasks?.all.p50 ?? 'n/a'} ms, p95=${metrics.rendererLongTasks?.all.p95 ?? 'n/a'} ms, max=${metrics.rendererLongTasks?.all.max ?? 'n/a'} ms, >=200ms: ${metrics.rendererLongTasks?.over200ms ?? 0}, >=500ms: ${metrics.rendererLongTasks?.over500ms ?? 0})`,
    '',
    '## Per-Phase Breakdown',
    '',
    '| Phase | Nav p50/p95 (ms) | Scroll dropped >33ms / >50ms | Max frame gap | Search (ms) | Photo open (ms) |',
    '| --- | --- | --- | ---: | ---: | ---: |',
    ...Object.entries(metrics.phases).map(
      ([p, v]) =>
        `| ${p} | ${v.nav.p50 ?? 'n/a'} / ${v.nav.p95 ?? 'n/a'} | ${v.scroll.dropped33} / ${v.scroll.dropped50} (${v.scroll.frames} frames) | ${v.scroll.maxGapMs ?? 'n/a'} ms | ${v.searchMs ?? 'n/a'} | ${v.photoOpenMs ?? 'n/a'} |`
    ),
    ''
  ].join('\n')
  writeFileSync(join(evidenceDir, 'report.md'), md)

  console.log('[resp] DONE:', JSON.stringify(metrics.summary))
  console.log('[resp] Main event loop:', JSON.stringify(metrics.mainEventLoop))
  console.log('[resp] Renderer long tasks:', JSON.stringify(metrics.rendererLongTasks?.all))
  console.log('[resp] Report saved to:', evidenceDir)

  if (metrics.rendererErrors.length > 0) {
    throw new Error(`Renderer exceptions observed: ${metrics.rendererErrors.join('; ')}`)
  }
  const navHomeCount = Object.values(metrics.phases).filter(
    (p) => typeof p.navByTarget?.['nav-home'] === 'number'
  ).length
  const requiredGaps = []
  if (metrics.summary.nav.count === 0) requiredGaps.push('nav')
  if (navHomeCount === 0) requiredGaps.push('nav-home')
  if (metrics.summary.search.count === 0) requiredGaps.push('search')
  if (metrics.summary.photoOpen.count === 0) requiredGaps.push('photoOpen')
  if (metrics.summary.dialogOpen.count === 0) requiredGaps.push('dialogOpen')
  if (!metrics.videoPlayback || typeof metrics.videoPlayback.readyMs !== 'number') {
    requiredGaps.push('videoPlayback')
  }
  if (requiredGaps.length > 0) {
    throw new Error(
      `Incomplete responsiveness audit — missing nonzero samples for: ${requiredGaps.join(', ')}`
    )
  }
  rmSync(sandboxRoot, { recursive: true, force: true })
}

main().catch((err) => {
  console.error('[resp] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
