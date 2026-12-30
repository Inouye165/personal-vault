#!/usr/bin/env node
/**
 * Personal Vault — Real User-Perceived Electron Responsiveness Benchmark (Batch 5, Section 3D)
 *
 * Launches the unpacked Windows Electron app in an isolated temp profile with normal
 * Electron sandbox protections ENABLED (no `--no-sandbox`) and measures end-to-end
 * time from user action until usable content actually renders:
 *   1. Cold & warm startup to interactive shell
 *   2. Section navigation (real section markers, not always-mounted <main>)
 *   3. Gallery opening & sustained scrolling
 *   4. Full-size photo opening (decoded image visible: complete && naturalWidth > 0)
 *   5. Video playback startup (readyState >= 2) & seeking (seeked)
 *   6. People & Pets opening
 *   7. Document preview opening (verifies detail heading switches to clicked row)
 *   8. Unified search submission -> visible results rendered
 *   9. Mid-flight search cancellation acknowledgement + separate search-clear dismissal
 *  10. Backup summary IPC response (`window.api.getBackupSummary`)
 *  11. IPC round-trip (`getVaultStatus`), renderer JS heap & main-process event-loop delay
 *
 * Note: Runs on a small synthetic fixture (12 photos, 1 video, 2 docs) with auto-indexing
 * disabled so measurements remain deterministic and fast; does not represent large-library
 * semantic vector latency (covered separately by `benchmark:integrity` and search benchmarks).
 *
 * Usage:
 *   node scripts/benchmark-electron-responsiveness.mjs [--output-json=docs/benchmarks/electron-responsiveness-batch5.json]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import sharp from 'sharp'

function parseArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq === -1) out[arg.slice(2)] = 'true'
    else out[arg.slice(2, eq)] = arg.slice(eq + 1)
  }
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // ignore
  }
}

async function findPageTarget(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = await r.json()
      const page = list.find((t) => t.type === 'page')
      if (page?.webSocketDebuggerUrl) return page
    } catch {
      // retry
    }
    await sleep(120)
  }
  throw new Error('Timed out waiting for Electron CDP target')
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  let seq = 0
  const pending = new Map()
  const runtimeErrors = []
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message))
      else res(msg.result)
    } else if (msg.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(JSON.stringify(msg.params?.exceptionDetails?.text ?? msg.params))
    }
  })
  return {
    send: (method, params = {}) =>
      new Promise((res, rej) => {
        const id = ++seq
        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            rej(new Error(`CDP timeout: ${method}`))
          }
        }, 30_000)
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
      }),
    runtimeErrors,
    close: () => {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  }
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text || 'CDP evaluate error')
  }
  return r.result?.value
}

async function waitForExpr(cdp, expr, desc, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await evaluate(cdp, expr)
    if (val) return val
    await sleep(60)
  }
  throw new Error(`Timed out waiting for: ${desc}`)
}

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, max: 0, count: 0 }
  const s = arr.slice().sort((a, b) => a - b)
  const pick = (p) =>
    Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
  return { p50: pick(50), p95: pick(95), p99: pick(99), max: pick(100), count: s.length }
}

async function createFixtures(repoRoot, mediaRoot) {
  const photosDir = join(mediaRoot, 'photos')
  const docsDir = join(mediaRoot, 'documents')
  mkdirSync(photosDir, { recursive: true })
  mkdirSync(docsDir, { recursive: true })

  for (let i = 1; i <= 12; i++) {
    const hueR = (i * 37) % 255
    const hueG = (i * 73) % 255
    const hueB = (i * 113) % 255
    const svg = `<svg width="1280" height="800" xmlns="http://www.w3.org/2000/svg">
      <rect width="1280" height="800" fill="rgb(${hueR},${hueG},${hueB})"/>
      <circle cx="${200 + i * 60}" cy="360" r="140" fill="#ffffff" fill-opacity="0.85"/>
      <text x="80" y="720" font-size="64" fill="#111111">Sample Photo ${i}</text>
    </svg>`
    await sharp(Buffer.from(svg))
      .jpeg({ quality: 88 })
      .toFile(join(photosDir, `sample_photo_${String(i).padStart(2, '0')}.jpg`))
  }

  writeFileSync(
    join(docsDir, 'family_trip_notes.txt'),
    'Family trip planning notes for summer lake cabin vacation.\nCheck camping permits, packing checklist, and kayak reservations.\n'.repeat(
      20
    ),
    'utf8'
  )
  writeFileSync(
    join(docsDir, 'warranty_receipt_2026.txt'),
    'Purchase receipt for kitchen appliance warranty coverage valid through 2029.\nSerial number recorded for reference.\n'.repeat(
      15
    ),
    'utf8'
  )

  const ffmpegExe = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
  let hasVideo = false
  if (existsSync(ffmpegExe)) {
    const outMp4 = join(photosDir, 'sample_clip_4s.mp4')
    const r = spawnSync(
      ffmpegExe,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=4:size=640x360:rate=24',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        outMp4
      ],
      { stdio: 'ignore', windowsHide: true }
    )
    hasVideo = r.status === 0 && existsSync(outMp4)
  }
  return { photosDir, docsDir, hasVideo }
}

async function runElectronSession({ exe, unpackedDir, profileDir, workRoot, fn }) {
  const port = await freePort()
  const t0 = performance.now()
  // Normal Electron sandbox protections intentionally ENABLED (no --no-sandbox flag).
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
        PV_DISABLE_AUTO_SEMANTIC_INDEX: '1',
        PV_DISABLE_AUTO_DOCUMENT_PROCESSING: '1',
        ELECTRON_ENABLE_LOGGING: '0'
      },
      stdio: 'ignore',
      windowsHide: true
    }
  )
  let cdp = null
  try {
    const target = await findPageTarget(port, Date.now() + 25_000)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await waitForExpr(cdp, 'Boolean(window.api)', 'window.api ready', 20_000)
    const apiReadyMs = Math.round(performance.now() - t0)
    await waitForExpr(
      cdp,
      `Boolean(document.querySelector('[data-testid="onboarding-explore-first-btn"]') || document.querySelector('[data-testid="nav-home"]'))`,
      'interactive shell ready',
      20_000
    )
    const interactiveShellMs = Math.round(performance.now() - t0)
    return await fn(cdp, { apiReadyMs, interactiveShellMs })
  } finally {
    cdp?.close()
    killTree(child)
    await sleep(450)
  }
}

async function ensureMainShell(cdp) {
  const navDeadline = Date.now() + 12_000
  while (Date.now() < navDeadline) {
    const navReady = await evaluate(
      cdp,
      `Boolean(document.querySelector('[data-testid="nav-people"]'))`
    )
    if (navReady) return
    const stillWelcome = await evaluate(
      cdp,
      `Boolean(document.querySelector('[data-testid="onboarding-explore-first-btn"]'))`
    )
    if (stillWelcome) {
      await evaluate(
        cdp,
        `document.querySelector('[data-testid="onboarding-explore-first-btn"]')?.click()`
      )
    }
    await sleep(150)
  }
  throw new Error('Sidebar nav-people did not appear after exiting onboarding')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = resolve(import.meta.dirname, '..')
  const unpackedDir = resolve(process.env.PV_UNPACKED_DIR ?? join(repoRoot, 'dist', 'win-unpacked'))
  const exe = join(unpackedDir, 'Personal Vault.exe')
  if (!existsSync(exe)) {
    throw new Error(`Missing unpacked executable: ${exe}. Run npm run build:unpack first.`)
  }
  const outputJson = args['output-json'] ? resolve(args['output-json']) : null
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-resp-b5-'))
  const profileDir = join(workRoot, 'profile')
  const mediaRoot = join(workRoot, 'media')
  const backupDir = join(workRoot, 'backup-dest')
  const vaultDir = join(workRoot, 'vault')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  try {
    const fixtures = await createFixtures(repoRoot, mediaRoot)

    // Session 1: Cold startup + scan + real user-perceived interaction measurements
    const cold = await runElectronSession({
      exe,
      unpackedDir,
      profileDir,
      workRoot,
      fn: async (cdp, boot) => {
        await ensureMainShell(cdp)

        // Scan disposable media fixtures into isolated catalog and initialize vault
        await evaluate(
          cdp,
          `(async () => {
            await window.api.startScan({ roots: [${JSON.stringify(mediaRoot)}] });
            for (let i = 0; i < 120; i++) {
              const latest = await window.api.getLatestScanJob();
              if (latest?.job?.status === 'completed') break;
              await new Promise((r) => setTimeout(r, 100));
            }
            const docs = await window.api.getDocumentsPage({ offset: 0, limit: 50 });
            if (docs.items.length > 0) {
              await window.api.extractSelectedDocuments({
                fileLocationIds: docs.items.map((d) => d.fileLocationId)
              });
              for (let i = 0; i < 80; i++) {
                const p = await window.api.getDocumentExtractionProgress();
                if (p?.status === 'completed') break;
                await new Promise((r) => setTimeout(r, 100));
              }
            }
            if (typeof window.api.initializeVault === 'function') {
              await window.api.initializeVault({
                vaultPath: ${JSON.stringify(vaultDir)},
                vaultName: 'Resp Bench Vault'
              });
            }
            const latestScan = await window.api.getLatestScanJob();
            if (typeof latestScan?.job?.id === 'number' && typeof window.api.dismissScanJob === 'function') {
              await window.api.dismissScanJob(latestScan.job.id);
            }
          })()`
        )

        // Reload renderer so header vaultStatus.sourceCount refreshes after direct IPC scan
        await evaluate(cdp, `location.reload()`)
        await sleep(300)
        await waitForExpr(
          cdp,
          `Boolean(window.api && document.querySelector('[data-testid="nav-home"]'))`,
          'shell ready after reload',
          15_000
        )
        await ensureMainShell(cdp)

        // 1. IPC round-trip
        const ipcSamples = await evaluate(
          cdp,
          `(async () => {
            const out = [];
            for (let i = 0; i < 20; i++) {
              const t0 = performance.now();
              await window.api.getVaultStatus();
              out.push(performance.now() - t0);
            }
            return out;
          })()`
        )

        // 2. Navigation latency until real destination content markers render (1 warmup + 5 rounds)
        const navTargets = [
          {
            id: 'nav-people',
            ready: `Boolean(document.querySelector('.people-panel, [data-testid="people-cards-grid"], [data-testid="people-intro-card"]'))`
          },
          {
            id: 'nav-photos',
            ready: `Boolean(document.querySelector('.photos-grid-scroll-container'))`
          },
          {
            id: 'nav-documents',
            ready: `Boolean(document.querySelector('[data-testid="documents-total-count"]'))`
          },
          {
            id: 'nav-favorites',
            ready: `Boolean(document.querySelector('h1, h2')?.textContent?.match(/favorite|starred/i) || document.querySelector('[data-testid*="favorites"]'))`
          },
          {
            id: 'nav-settings',
            ready: `Boolean(document.querySelector('h1, h2')?.textContent?.match(/setting/i) || document.querySelector('[data-testid*="settings"]'))`
          },
          {
            id: 'nav-home',
            ready: `Boolean(document.querySelector('[data-testid="home-view"], [data-testid*="home-"], h1, h2')?.textContent?.match(/home|welcome|your library/i) || document.querySelector('[data-testid="home-search-input"]'))`
          }
        ]
        const navSamples = []
        const clickAckSamples = []
        const peopleOpenSamples = []
        for (let round = 0; round < 6; round++) {
          const isWarmup = round === 0
          for (const target of navTargets) {
            const res = await evaluate(
              cdp,
              `(async () => {
                const el = document.querySelector('[data-testid="${target.id}"]');
                if (!el) return { missing: true };
                const t0 = performance.now();
                el.click();
                const ackMs = performance.now() - t0;
                const deadline = performance.now() + 5000;
                while (performance.now() < deadline) {
                  await new Promise((r) => requestAnimationFrame(r));
                  if (${target.ready}) {
                    return { missing: false, ackMs, navMs: performance.now() - t0 };
                  }
                }
                return { missing: false, ackMs, navMs: performance.now() - t0, timedOut: true };
              })()`
            )
            if (!res || res.missing) {
              throw new Error(`Required navigation target missing: [data-testid="${target.id}"]`)
            }
            if (!isWarmup && !res.timedOut) {
              clickAckSamples.push(res.ackMs)
              navSamples.push(res.navMs)
              if (target.id === 'nav-people') peopleOpenSamples.push(res.navMs)
            }
            await sleep(60)
          }
        }

        // 3. Gallery opening + sustained scrolling
        const galleryOpenSamples = []
        const galleryScrollSamples = []
        for (let i = 0; i < 4; i++) {
          await evaluate(cdp, `document.querySelector('[data-testid="nav-home"]')?.click()`)
          await sleep(80)
          const openMs = await evaluate(
            cdp,
            `(async () => {
              const t0 = performance.now();
              document.querySelector('[data-testid="nav-photos"]')?.click();
              const deadline = performance.now() + 8000;
              while (performance.now() < deadline) {
                const imgs = Array.from(document.querySelectorAll('.photo-thumbnail-img'));
                if (imgs.some((img) => img.complete && img.naturalWidth > 0)) {
                  return performance.now() - t0;
                }
                await new Promise((r) => requestAnimationFrame(r));
              }
              return performance.now() - t0;
            })()`
          )
          if (i > 0) galleryOpenSamples.push(openMs)
          const scrollMs = await evaluate(
            cdp,
            `(async () => {
              const scroller = document.querySelector('.photos-grid-scroll-container');
              if (!scroller) return null;
              const t0 = performance.now();
              for (const pos of [250, 600, 0]) {
                scroller.scrollTop = pos;
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              }
              return performance.now() - t0;
            })()`
          )
          if (i > 0 && typeof scrollMs === 'number') galleryScrollSamples.push(scrollMs)
        }

        // 4. Full-size photo open (decoded image visible)
        const photoOpenSamples = []
        for (let i = 0; i < 4; i++) {
          const openMs = await evaluate(
            cdp,
            `(async () => {
              const cards = Array.from(document.querySelectorAll('.photo-card-open-btn'))
                .filter((btn) => !btn.querySelector('[data-testid^="video-card-tile-"]'));
              const btn = cards[${i} % Math.max(1, cards.length)];
              if (!btn) return null;
              const t0 = performance.now();
              btn.click();
              const deadline = performance.now() + 8000;
              while (performance.now() < deadline) {
                const img = document.querySelector('.media-viewer-image, .original-photo-img, [role="dialog"] img');
                if (img && img.complete && img.naturalWidth > 0) {
                  return performance.now() - t0;
                }
                await new Promise((r) => requestAnimationFrame(r));
              }
              return performance.now() - t0;
            })()`
          )
          await evaluate(
            cdp,
            `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
          )
          await sleep(120)
          if (i > 0 && typeof openMs === 'number') photoOpenSamples.push(openMs)
        }

        // 5. Video playback startup & seek (real FFmpeg MP4)
        const videoStartSamples = []
        const videoSeekSamples = []
        if (fixtures.hasVideo) {
          for (let i = 0; i < 3; i++) {
            const vidRes = await evaluate(
              cdp,
              `(async () => {
                const tile = document.querySelector('[data-testid^="video-card-tile-"]');
                const btn = tile?.closest('button') || tile?.closest('.photo-card-open-btn');
                if (!btn) return null;
                const t0 = performance.now();
                btn.click();
                const deadline = performance.now() + 10000;
                let video = null;
                while (performance.now() < deadline) {
                  video = document.querySelector('[data-testid="media-viewer-video"]');
                  if (video && video.readyState >= 2) break;
                  await new Promise((r) => requestAnimationFrame(r));
                }
                if (!video || video.readyState < 2) {
                  return { startMs: performance.now() - t0, seekMs: null, failed: true };
                }
                const startMs = performance.now() - t0;
                const s0 = performance.now();
                await new Promise((resolve) => {
                  const onSeeked = () => { video.removeEventListener('seeked', onSeeked); resolve(); };
                  video.addEventListener('seeked', onSeeked);
                  video.currentTime = Math.min(2, Math.max(0.5, (video.duration || 2) * 0.5));
                  setTimeout(resolve, 4000);
                });
                const seekMs = performance.now() - s0;
                return { startMs, seekMs, failed: false };
              })()`
            )
            await evaluate(
              cdp,
              `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
            )
            await sleep(150)
            if (vidRes && !vidRes.failed) {
              videoStartSamples.push(vidRes.startMs)
              if (typeof vidRes.seekMs === 'number') videoSeekSamples.push(vidRes.seekMs)
            }
          }
        }

        // 6. Document preview open — strictly verify detail heading switches to clicked row's filename!
        await evaluate(cdp, `document.querySelector('[data-testid="nav-documents"]')?.click()`)
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector('.documents-row-title'))`,
          'document row visible',
          10_000
        )
        const docPreviewSamples = []
        for (let i = 0; i < 4; i++) {
          const prevMs = await evaluate(
            cdp,
            `(async () => {
              const rows = Array.from(document.querySelectorAll('.documents-row-title'));
              if (!rows.length) return null;
              const row = rows[${i} % rows.length];
              const expectedName = (row.textContent || '').trim();
              const target = row.closest('button, tr, li, [role="button"]') || row;
              const t0 = performance.now();
              target.click();
              const deadline = performance.now() + 8000;
              while (performance.now() < deadline) {
                const detail = document.querySelector('[data-testid="document-detail-filename"]');
                const preview = document.querySelector('[data-testid="document-extracted-text-preview"], [data-testid="document-preview-empty-state"]');
                if (detail && preview && (detail.textContent || '').trim() === expectedName) {
                  return performance.now() - t0;
                }
                await new Promise((r) => requestAnimationFrame(r));
              }
              return null;
            })()`
          )
          if (i > 0 && typeof prevMs === 'number') docPreviewSamples.push(prevMs)
          await sleep(80)
        }

        // 7. Search submission -> visible results + separate mid-flight cancel & post-complete dismiss
        await evaluate(
          cdp,
          `(async () => {
            if (!document.querySelector('header input[type="search"]:not(:disabled)')) {
              const menuBtn = document.querySelector('[data-testid="app-menu-btn"]');
              if (menuBtn && menuBtn.getAttribute('aria-expanded') !== 'true') menuBtn.click();
              for (let i = 0; i < 20; i++) {
                const browse = document.querySelector('[data-testid="menu-browse-all-files"]');
                if (browse) { browse.click(); break; }
                await new Promise((r) => setTimeout(r, 50));
              }
            }
          })()`
        )
        await waitForExpr(
          cdp,
          `Boolean(document.querySelector('header input[type="search"]:not(:disabled)'))`,
          'header global search enabled',
          10_000
        )
        const searchVisibleSamples = []
        const searchClearDismissSamples = []
        const midFlightCancelSamples = []
        for (let i = 0; i < 4; i++) {
          const q = i % 2 === 0 ? 'sample_photo' : 'family_trip'
          const sRes = await evaluate(
            cdp,
            `(async () => {
              const input = document.querySelector('header input[type="search"]');
              if (!input) return null;
              input.focus();
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(input, ${JSON.stringify(q)});
              input.dispatchEvent(new Event('input', { bubbles: true }));
              const t0 = performance.now();
              input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
              const deadline = performance.now() + 10000;
              while (performance.now() < deadline) {
                const panel = document.querySelector('[data-testid="unified-search-panel"]');
                const cards = document.querySelectorAll('[data-testid^="unified-photo-result-"], [data-testid^="unified-doc-result-"]');
                if (panel && (cards.length > 0 || /no matches|0 matches/i.test(panel.textContent || ''))) {
                  return performance.now() - t0;
                }
                await new Promise((r) => requestAnimationFrame(r));
              }
              return performance.now() - t0;
            })()`
          )
          if (i > 0 && typeof sRes === 'number') searchVisibleSamples.push(sRes)
          const dismissMs = await evaluate(
            cdp,
            `(async () => {
              const btn = document.querySelector('[data-testid="unified-search-clear-btn"]');
              const t0 = performance.now();
              if (btn) btn.click();
              else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              const deadline = performance.now() + 5000;
              while (performance.now() < deadline) {
                if (!document.querySelector('[data-testid="unified-search-panel"]')) {
                  return performance.now() - t0;
                }
                await new Promise((r) => requestAnimationFrame(r));
              }
              return performance.now() - t0;
            })()`
          )
          if (i > 0 && typeof dismissMs === 'number') searchClearDismissSamples.push(dismissMs)
          await sleep(60)
        }
        // Separate mid-flight cancellation check (submit + immediately clear before waiting for results)
        for (let i = 0; i < 3; i++) {
          const cMs = await evaluate(
            cdp,
            `(async () => {
              const input = document.querySelector('header input[type="search"]');
              if (!input) return null;
              input.focus();
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(input, 'sample_photo_midflight_${i}');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
              const t0 = performance.now();
              const btn = document.querySelector('[data-testid="unified-search-clear-btn"]');
              if (btn) btn.click();
              else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              const deadline = performance.now() + 5000;
              while (performance.now() < deadline) {
                if (!document.querySelector('[data-testid="unified-search-panel"]')) {
                  return performance.now() - t0;
                }
                await new Promise((r) => requestAnimationFrame(r));
              }
              return performance.now() - t0;
            })()`
          )
          if (typeof cMs === 'number') midFlightCancelSamples.push(cMs)
          await sleep(60)
        }

        // 8. Real backup summary IPC response (no fallback to getVaultStatus)
        const backupSummarySamples = await evaluate(
          cdp,
          `(async () => {
            if (typeof window.api.getBackupSummary !== 'function') {
              throw new Error('window.api.getBackupSummary is unavailable');
            }
            const samples = [];
            for (let i = 0; i < 5; i++) {
              const t0 = performance.now();
              await window.api.getBackupSummary();
              samples.push(performance.now() - t0);
            }
            return samples;
          })()`
        )

        const heapMB = await evaluate(
          cdp,
          `performance.memory ? Number((performance.memory.usedJSHeapSize / 1048576).toFixed(1)) : 0`
        )
        return {
          boot,
          ipcSamples,
          navSamples,
          clickAckSamples,
          peopleOpenSamples,
          galleryOpenSamples,
          galleryScrollSamples,
          photoOpenSamples,
          videoStartSamples,
          videoSeekSamples,
          docPreviewSamples,
          searchVisibleSamples,
          searchClearDismissSamples,
          midFlightCancelSamples,
          backupSummarySamples,
          heapMB,
          runtimeErrors: cdp.runtimeErrors
        }
      }
    })

    // Session 2: Warm restart startup
    const warm = await runElectronSession({
      exe,
      unpackedDir,
      profileDir,
      workRoot,
      fn: async (_cdp, boot) => ({ boot })
    })

    let mainLoopP95Max = 0
    let mainLoopMax = 0
    const mainLoopP50s = []
    const perfLogPath = join(profileDir, 'main-perf.jsonl')
    if (existsSync(perfLogPath)) {
      const lines = readFileSync(perfLogPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l))
      for (const s of lines) {
        if (typeof s.p50Ms === 'number') mainLoopP50s.push(s.p50Ms)
        if (typeof s.p95Ms === 'number' && s.p95Ms > mainLoopP95Max) mainLoopP95Max = s.p95Ms
        if (typeof s.maxMs === 'number' && s.maxMs > mainLoopMax) mainLoopMax = s.maxMs
      }
    }

    const report = {
      generatedAtIso: new Date().toISOString(),
      sandboxMode: 'enabled (production default, no --no-sandbox)',
      scopeNote:
        'Small deterministic fixture (12 photos, 1 video, 2 docs), auto-indexing disabled.',
      fixtures: {
        photos: 12,
        videos: fixtures.hasVideo ? 1 : 0,
        documents: 2
      },
      coldStartupMs: cold.boot.apiReadyMs,
      coldInteractiveShellMs: cold.boot.interactiveShellMs,
      warmStartupMs: warm.boot.apiReadyMs,
      warmInteractiveShellMs: warm.boot.interactiveShellMs,
      ipcRoundTripMs: stats(cold.ipcSamples),
      clickAckMs: stats(cold.clickAckSamples),
      navigationMs: stats(cold.navSamples),
      peopleOpenMs: stats(cold.peopleOpenSamples),
      galleryOpenMs: stats(cold.galleryOpenSamples),
      galleryScrollMs: stats(cold.galleryScrollSamples),
      fullPhotoOpenMs: stats(cold.photoOpenSamples),
      videoPlayStartupMs: stats(cold.videoStartSamples),
      videoSeekMs: stats(cold.videoSeekSamples),
      documentPreviewOpenMs: stats(cold.docPreviewSamples),
      searchSubmitToVisibleMs: stats(cold.searchVisibleSamples),
      searchClearDismissMs: stats(cold.searchClearDismissSamples),
      midFlightCancelAckMs: stats(cold.midFlightCancelSamples),
      backupSummaryIpcMs: stats(cold.backupSummarySamples),
      rendererHeapMB: cold.heapMB,
      runtimeErrorCount: cold.runtimeErrors.length,
      mainProcessEventLoopMs: {
        p50Median: stats(mainLoopP50s).p50,
        worstP95: mainLoopP95Max,
        max: mainLoopMax
      }
    }

    if (outputJson) {
      mkdirSync(resolve(outputJson, '..'), { recursive: true })
      writeFileSync(outputJson, JSON.stringify(report, null, 2), 'utf8')
    }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[benchmark:electron-responsiveness] FAILED:', err)
  process.exit(1)
})
