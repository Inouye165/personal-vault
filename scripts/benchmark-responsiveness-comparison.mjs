#!/usr/bin/env node
/**
 * Personal Vault — Controlled Responsiveness Comparison Benchmark (Batch 5B, Section 3)
 *
 * Compares the REAL sandboxed unpacked `Personal Vault.exe` across three controlled regimes:
 *   - Run A: Quiet machine (idle background)
 *   - Run B: Realistic active background processing (concurrent People/CLIP indexing + backup)
 *   - Run C: Constrained resource contention (`PV_RESOURCE_PROFILE=low` + local disk/CPU contention)
 *
 * Measures p50, p95, p99, and max latency (ms) across all 8 required user interactions:
 *   1. Gallery scrolling
 *   2. Opening photos
 *   3. Starting video playback
 *   4. Video seeking
 *   5. Unified search response
 *   6. Opening People & Pets
 *   7. Switching sections
 *   8. Cancelling background operations
 *
 * Plus main-process event-loop delay and stall attribution from `main-perf.jsonl`.
 * Saves results to `docs/benchmarks/batch5b-responsiveness-comparison.json`.
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { generateRealisticLibrary } from './lib/realistic-library-generator.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, max: 0, count: 0 }
  const s = arr.slice().sort((a, b) => a - b)
  const pick = (p) =>
    Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
  return { p50: pick(50), p95: pick(95), p99: pick(99), max: pick(100), count: s.length }
}

async function freePort() {
  return await new Promise((res, rej) => {
    const srv = createNetServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => res(port))
    })
    srv.on('error', rej)
  })
}

function killTree(child) {
  if (!child?.pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
    } else child.kill('SIGKILL')
  } catch {
    // ignore
  }
}

async function waitForPage(port, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (r.ok) {
        const list = await r.json()
        const page = list.find(
          (t) => t.type === 'page' && t.webSocketDebuggerUrl && !t.url.startsWith('devtools://')
        )
        if (page) return page
      }
    } catch {
      // retry
    }
    await sleep(120)
  }
  throw new Error(`Timed out waiting for CDP target on port ${port}`)
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message))
      else res(msg.result)
    }
  })
  const send = (method, params = {}, timeoutMs = 30_000) =>
    new Promise((res, rej) => {
      const id = ++seq
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          rej(new Error(`CDP timeout: ${method}`))
        }
      }, timeoutMs)
      pending.set(id, {
        res: (v) => {
          clearTimeout(timer)
          res(v)
        },
        rej: (e) => {
          clearTimeout(timer)
          rej(e)
        }
      })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression, timeoutMs = 30_000) => {
    const r = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs
    )
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'CDP eval error')
    return r.result?.value
  }
  await send('Runtime.enable')
  return {
    evaluate,
    close: () => {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
  }
}

function parseMainPerf(perfLogPath, sinceTs) {
  const maxArr = []
  const p50Arr = []
  const stalls250 = []
  const stalls1000 = []
  if (!existsSync(perfLogPath)) {
    return {
      eventLoopMaxMs: stats([]),
      eventLoopP50Ms: stats([]),
      stallOver250ms: 0,
      stallOver1000ms: 0,
      worstOps: []
    }
  }
  const lines = readFileSync(perfLogPath, 'utf8').split(/\r?\n/).filter(Boolean)
  for (const line of lines) {
    try {
      const o = JSON.parse(line)
      if (o.ts < sinceTs) continue
      const mx = Number(o.maxMs ?? 0)
      maxArr.push(mx)
      p50Arr.push(Number(o.p50Ms ?? 0))
      if (mx > 250)
        stalls250.push({
          ts: o.ts,
          maxMs: mx,
          activeOps: o.activeOps ?? [],
          recentOps: (o.recentOps ?? []).slice(-4)
        })
      if (mx > 1000)
        stalls1000.push({
          ts: o.ts,
          maxMs: mx,
          activeOps: o.activeOps ?? [],
          recentOps: (o.recentOps ?? []).slice(-4)
        })
    } catch {
      // skip
    }
  }
  stalls250.sort((a, b) => b.maxMs - a.maxMs)
  return {
    eventLoopMaxMs: stats(maxArr),
    eventLoopP50Ms: stats(p50Arr),
    stallOver250ms: stalls250.length,
    stallOver1000ms: stalls1000.length,
    worstOps: stalls250.slice(0, 6)
  }
}

async function launch(exe, unpackedDir, workRoot, profileDir, stagedModels, extraEnv = {}) {
  const port = await freePort()
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--test-mode',
      `--test-root=${workRoot}`
    ],
    {
      cwd: unpackedDir,
      env: {
        ...process.env,
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: workRoot,
        PV_TEST_PERF_LOG: '1',
        PV_TEST_MODEL_IMPORT_DIR: stagedModels.clip,
        PV_TEST_DOC_MODEL_IMPORT_DIR: stagedModels.bge,
        PV_TEST_OCR_MODEL_IMPORT_DIR: stagedModels.ocr,
        PV_TEST_PEOPLE_MODEL_IMPORT_DIR: stagedModels.people,
        ...extraEnv
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }
  )
  child.stdout?.on('data', () => {})
  child.stderr?.on('data', () => {})
  const target = await waitForPage(port)
  const cdp = await connectCdp(target.webSocketDebuggerUrl)
  const dl = Date.now() + 20_000
  while (Date.now() < dl) {
    if (await cdp.evaluate('Boolean(window.api)')) break
    await sleep(100)
  }
  const wdl = Date.now() + 15_000
  while (Date.now() < wdl) {
    if (await cdp.evaluate(`Boolean(document.querySelector('[data-testid="nav-people"]'))`)) break
    await cdp.evaluate(
      `document.querySelector('[data-testid="onboarding-explore-first-btn"]')?.click()`
    )
    await sleep(150)
  }
  return { child, cdp }
}

async function measureInteractions(cdp, iterations, backupDestId, recoverySecret, mode) {
  const out = {
    galleryScroll: [],
    photoOpen: [],
    videoPlayStart: [],
    videoSeek: [],
    unifiedSearch: [],
    openPeople: [],
    sectionSwitch: [],
    cancelOp: []
  }
  const queries = [
    'alpine sunrise mountain',
    'bicycle city park',
    'pharmacy receipt copay',
    'lake cabin itinerary'
  ]
  const sections = [
    'nav-photos',
    'nav-documents',
    'nav-favorites',
    'nav-settings',
    'nav-home',
    'nav-people'
  ]

  for (let i = 0; i < iterations; i++) {
    if (mode !== 'quiet' && i % 3 === 0 && backupDestId) {
      await cdp
        .evaluate(
          `window.api.startBackup({ destinationId: ${JSON.stringify(backupDestId)}, recoverySecret: ${JSON.stringify(recoverySecret)} }).catch(() => null)`
        )
        .catch(() => {})
    }

    // Section switch + Open People & Pets
    const secId = sections[i % sections.length]
    const sMs = await cdp.evaluate(`(async () => {
      const el = document.querySelector('[data-testid="${secId}"]');
      if (!el) return null;
      const t0 = performance.now();
      el.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return performance.now() - t0;
    })()`)
    if (typeof sMs === 'number') {
      out.sectionSwitch.push(sMs)
      if (secId === 'nav-people') out.openPeople.push(sMs)
    }

    // Gallery scroll + Photo open
    await cdp.evaluate(`document.querySelector('[data-testid="nav-photos"]')?.click()`)
    await sleep(60)
    const scMs = await cdp.evaluate(`(async () => {
      const sc = document.querySelector('.photos-grid-scroll-container');
      if (!sc) return null;
      const t0 = performance.now();
      sc.scrollTop = 360;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      sc.scrollTop = 0;
      return performance.now() - t0;
    })()`)
    if (typeof scMs === 'number') out.galleryScroll.push(scMs)

    const pMs = await cdp.evaluate(`(async () => {
      try {
        const closeBtn = document.querySelector('.media-viewer-close-btn');
        if (closeBtn) closeBtn.click();
        document.querySelector('[data-testid="media-filter-photo"]')?.click();
        let cards = [];
        const cdl = performance.now() + 2000;
        while (performance.now() < cdl) {
          cards = Array.from(document.querySelectorAll('.photo-card-open-btn'))
            .filter((b) => !b.querySelector('[data-testid^="video-card-tile-"]'))
            .filter((b) => !/corrupt_|mislabeled_|zero_byte_|unsupported_|minimal_sample\\.heic/i.test(b.getAttribute('aria-label') || b.textContent || ''));
          if (cards.length > 0) break;
          await new Promise((r) => setTimeout(r, 40));
        }
        if (!cards.length) return null;
        const t0 = performance.now();
        cards[${i} % cards.length].click();
        const dl = performance.now() + 4000;
        let found = false;
        while (performance.now() < dl) {
          const img = document.querySelector('[data-testid="photos-original-img"], .media-viewer-img');
          if (img && img.complete && img.naturalWidth > 0) { found = true; break; }
          await new Promise((r) => setTimeout(r, 30));
        }
        const el = performance.now() - t0;
        const c2 = document.querySelector('.media-viewer-close-btn');
        if (c2) c2.click();
        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return found ? el : null;
      } finally {
        document.querySelector('[data-testid="media-filter-all"]')?.click();
      }
    })()`)
    if (typeof pMs === 'number') out.photoOpen.push(pMs)

    // Video play start + seek (deterministically switch virtualized Photos filter to Videos)
    if (i % 2 === 0) {
      const vr = await cdp.evaluate(
        `(async () => {
        try {
          const videoFilterBtn = document.querySelector('[data-testid="media-filter-video"]');
          if (videoFilterBtn) videoFilterBtn.click();
          let tile = null;
          const tdl = performance.now() + 2500;
          while (performance.now() < tdl) {
            tile = document.querySelector('[data-testid^="video-card-tile-"]');
            if (tile) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          const btn = tile?.closest('button') || tile?.closest('.photo-card-open-btn');
          if (!btn) return null;
          const t0 = performance.now();
          btn.click();
          let v = null;
          const dl = performance.now() + 5000;
          while (performance.now() < dl) {
            v = document.querySelector('[data-testid="media-viewer-video"]');
            if (v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0) break;
            await new Promise((r) => setTimeout(r, 60));
          }
          if (!v || v.readyState < 1 || !Number.isFinite(v.duration) || v.duration <= 0) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return null;
          }
          await v.play().catch(() => {});
          const playMs = performance.now() - t0;
          const ts0 = performance.now();
          await new Promise((rs) => {
            const tmr = setTimeout(rs, 2500);
            v.addEventListener('seeked', () => { clearTimeout(tmr); rs(); }, { once: true });
            v.currentTime = Math.min(1.5, v.duration * 0.5);
          });
          const seekMs = performance.now() - ts0;
          v.pause();
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return { playMs, seekMs };
        } finally {
          document.querySelector('[data-testid="media-filter-all"]')?.click();
          await new Promise((r) => requestAnimationFrame(r));
        }
      })()`,
        15_000
      )
      if (vr) {
        out.videoPlayStart.push(vr.playMs)
        out.videoSeek.push(vr.seekMs)
      }
    }

    // Unified search
    await cdp.evaluate(`(async () => {
      if (!document.querySelector('header input[type="search"]:not(:disabled)')) {
        document.querySelector('[data-testid="app-menu-btn"]')?.click();
        await new Promise((r) => setTimeout(r, 60));
        document.querySelector('[data-testid="menu-browse-all-files"]')?.click();
        await new Promise((r) => setTimeout(r, 60));
      }
    })()`)
    const q = queries[i % queries.length]
    const qMs = await cdp.evaluate(`(async () => {
      const inp = document.querySelector('header input[type="search"]:not(:disabled)');
      if (!inp) return null;
      inp.focus();
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(inp, ${JSON.stringify(q)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const t0 = performance.now();
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      const dl = performance.now() + 8000;
      while (performance.now() < dl) {
        const p = document.querySelector('[data-testid="unified-search-panel"]');
        const cards = document.querySelectorAll('[data-testid^="unified-photo-open-"], [data-testid^="unified-doc-open-"]');
        const emptyState = Boolean(document.querySelector('[data-testid="unified-empty-results"]'));
        if (p && (cards.length > 0 || emptyState || /no matches|0 matches|0 results/i.test(p.textContent || ''))) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const el = performance.now() - t0;
      document.querySelector('[data-testid="unified-search-clear-btn"]')?.click();
      return el;
    })()`)
    if (typeof qMs === 'number') out.unifiedSearch.push(qMs)

    // Cancel background operation latency
    if (i % 3 === 1 && backupDestId) {
      const cMs = await cdp.evaluate(`(async () => {
        const job = await window.api.startBackup({ destinationId: ${JSON.stringify(backupDestId)}, recoverySecret: ${JSON.stringify(recoverySecret)} });
        if (!job?.id) return null;
        const t0 = performance.now();
        await window.api.cancelBackup(job.id);
        return performance.now() - t0;
      })()`)
      if (typeof cMs === 'number') out.cancelOp.push(cMs)
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, arr]) => [k, stats(arr)]))
}

async function main() {
  const repoRoot = resolve(import.meta.dirname, '..')
  const unpackedDir = resolve(process.env.PV_UNPACKED_DIR ?? join(repoRoot, 'dist', 'win-unpacked'))
  const exe = join(unpackedDir, 'Personal Vault.exe')
  const outPath = join(repoRoot, 'docs', 'benchmarks', 'batch5b-responsiveness-comparison.json')
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-resp-abc-'))
  const profileDir = join(workRoot, 'profile')
  const mediaDir = join(workRoot, 'media')
  const vaultDir = join(workRoot, 'vault')
  const backupDir = join(workRoot, 'backup-dest')
  const contentionFile = join(workRoot, 'contention.bin')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const modelsSrc = join(repoRoot, 'temp', 'fresh-verified-models')
  const stage = (rel, name) => {
    const dst = join(workRoot, 'model-import', name)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(join(modelsSrc, rel), dst, { recursive: true })
    return dst
  }
  const stagedModels = {
    clip: stage('semantic-models/Xenova--clip-vit-base-patch32@6b7c5237', 'clip'),
    bge: stage('models/doc-semantic/Xenova--bge-small-en-v1.5@ea104dac', 'bge'),
    ocr: stage('models/ocr/tesseract-ocr--tessdata_fast--eng@65727574', 'ocr'),
    people: stage('people-models/active', 'people')
  }

  const recoverySecret = 'Batch5B-Resp-Bench-Secret-2026!'
  const perfLogPath = join(profileDir, 'main-perf.jsonl')
  let app = null
  let contentionTimer = null

  try {
    console.log('[resp-abc] Generating rehearsal library...')
    await generateRealisticLibrary({
      repoRoot,
      targetDir: mediaDir,
      allowedBaseDir: workRoot,
      preset: 'rehearsal'
    })

    app = await launch(exe, unpackedDir, workRoot, profileDir, stagedModels)
    // Seed scan + models + backup destination
    await app.cdp.evaluate(
      `(async () => {
      await window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] });
      for (let i = 0; i < 120; i++) {
        const j = await window.api.getLatestScanJob();
        if (j?.job?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const v = await window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Resp Vault' });
      await window.api.startImport({ vaultId: v.vault.vaultId, selection: 'all_unimported' });
      for (let i = 0; i < 120; i++) {
        const p = await window.api.getActiveImportJob?.();
        if (!p?.job || p.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await window.api.importOcrModel();
      await window.api.importDocSemanticModel();
      await window.api.importSemanticModelFromFolder();
      await window.api.importPeopleModelsFromFolder();
      await window.api.startDocumentExtraction({ scope: 'all' }).catch((e) => {
        if (!/already running/i.test(e?.message || '')) throw e;
      });
      for (let i = 0; i < 80; i++) {
        const p = await window.api.getDocumentExtractionProgress();
        if (p?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`,
      120_000
    )

    const dest = await app.cdp.evaluate(`window.api.configureBackupDestination({
      name: 'Resp Backup', kind: 'local_fs', targetPath: ${JSON.stringify(backupDir)}, createDirectory: true, encryptionMode: 'aes-256-gcm-v1'
    })`)
    const destId = dest?.id ?? null

    // Finish initial OCR/BGE/CLIP indexing so Run A truly represents quiet steady state
    await app.cdp.evaluate(
      `(async () => {
      const startIfIdle = async (getProg, startFn) => {
        const cur = await getProg().catch(() => null);
        if (!cur || cur.status !== 'running') {
          await startFn().catch((e) => {
            if (!/already running/i.test(e?.message || '')) throw e;
          });
        }
      };
      await startIfIdle(() => window.api.getDocumentOcrProgress(), () => window.api.startDocumentOcr({ scope: 'all' }));
      for (let i = 0; i < 160; i++) { const p = await window.api.getDocumentOcrProgress(); if (p?.status === 'completed') break; await new Promise((r) => setTimeout(r, 200)); }
      await startIfIdle(() => window.api.getDocumentSemanticProgress(), () => window.api.startDocumentSemanticIndexing({ scope: 'all' }));
      for (let i = 0; i < 160; i++) { const p = await window.api.getDocumentSemanticProgress(); if (p?.status === 'completed') break; await new Promise((r) => setTimeout(r, 200)); }
      await startIfIdle(() => window.api.getSemanticIndexProgress(), () => window.api.startSemanticIndexing());
      for (let i = 0; i < 240; i++) { const p = await window.api.getSemanticIndexProgress(); if (p?.status === 'completed') break; await new Promise((r) => setTimeout(r, 250)); }
      const s = await window.api.getLatestScanJob();
      if (typeof s?.job?.id === 'number') await window.api.dismissScanJob(s.job.id);
    })()`,
      180_000
    )

    // Reload renderer so header search reflects newly scanned folder before Run A
    await app.cdp.evaluate(`location.reload()`)
    await sleep(400)
    const rdl = Date.now() + 20_000
    while (Date.now() < rdl) {
      if (
        await app.cdp
          .evaluate(`Boolean(window.api && document.querySelector('[data-testid="nav-people"]'))`)
          .catch(() => false)
      )
        break
      await sleep(150)
    }

    // RUN A: Quiet machine
    console.log('[resp-abc] Running A (quiet)...')
    const tsA = Date.now()
    const runAInteractions = await measureInteractions(app.cdp, 12, destId, recoverySecret, 'quiet')
    await sleep(1200)
    const runAMain = parseMainPerf(perfLogPath, tsA)

    // RUN B: Realistic active background processing (People indexing + backup)
    console.log('[resp-abc] Running B (active background processing)...')
    const tsB = Date.now()
    await app.cdp.evaluate(`window.api.startPeopleIndexing({ scopeMode: 'all' }).catch(() => null)`)
    const runBInteractions = await measureInteractions(
      app.cdp,
      12,
      destId,
      recoverySecret,
      'active'
    )
    await sleep(1200)
    const runBMain = parseMainPerf(perfLogPath, tsB)
    const diagB = await app.cdp.evaluate(`window.api.getPhotosDiagnostics?.().catch(() => null)`)

    app.cdp.close()
    killTree(app.child)
    app = null
    await sleep(600)

    // RUN C: Constrained resource contention (PV_RESOURCE_PROFILE=low + local disk/CPU pulse)
    console.log('[resp-abc] Running C (PV_RESOURCE_PROFILE=low + contention)...')
    app = await launch(exe, unpackedDir, workRoot, profileDir, stagedModels, {
      PV_RESOURCE_PROFILE: 'low'
    })
    const buf = Buffer.alloc(4 * 1024 * 1024, 0x5a)
    contentionTimer = setInterval(() => {
      try {
        writeFileSync(contentionFile, buf)
      } catch {
        /* ignore */
      }
    }, 350)
    const tsC = Date.now()
    await app.cdp.evaluate(`window.api.startPeopleIndexing({ scopeMode: 'all' }).catch(() => null)`)
    const runCInteractions = await measureInteractions(
      app.cdp,
      12,
      destId,
      recoverySecret,
      'contention'
    )
    await sleep(1200)
    const runCMain = parseMainPerf(perfLogPath, tsC)
    const diagC = await app.cdp.evaluate(`window.api.getPhotosDiagnostics?.().catch(() => null)`)

    const report = {
      generatedAtIso: new Date().toISOString(),
      batch5HistoricalBaseline: {
        worstObservedEventLoopSpikeMs: 5129.63,
        spikeTimestampMinutes: 19.91,
        rootCause:
          'Synchronous execFileSync(powershell.exe Get-CimInstance) inside backup/location-info.ts (5s timeout hit)',
        activeEventLoopMedianMs: '710-727 ms'
      },
      runs: {
        runA_quiet: { interactionsMs: runAInteractions, mainProcess: runAMain },
        runB_activeBackground: {
          interactionsMs: runBInteractions,
          mainProcess: runBMain,
          peakAppLiveWorkers: diagB?.peakAppLiveWorkers ?? 0
        },
        runC_constrainedContention: {
          resourceProfile:
            'low (maxLiveWorkers=2, maxConcurrentFfmpeg=1, reserveInteractiveAtTwo=true)',
          interactionsMs: runCInteractions,
          mainProcess: runCMain,
          peakAppLiveWorkers: diagC?.peakAppLiveWorkers ?? 0
        }
      }
    }
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
    console.log(`[resp-abc] WROTE ${outPath}`)
    console.log(JSON.stringify(report, null, 2))
  } finally {
    if (contentionTimer) clearInterval(contentionTimer)
    if (app) {
      app.cdp.close()
      killTree(app.child)
    }
    try {
      rmSync(workRoot, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('[resp-abc] FAILED:', err)
  process.exit(1)
})
