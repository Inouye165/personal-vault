#!/usr/bin/env node
/**
 * Batch 2 Closeout (A8) — Genuine-duration synthetic video acceptance verifier.
 *
 * Generates low-resolution, 1-fps static-scene MP4 files with REAL FFprobe-verified
 * durations (no manually seeded duration metadata), scans & hashes them inside the
 * unpacked Personal Vault executable using an isolated TEST MODE profile, verifies
 * duration boundary queries, multi-page pagination (>12 clips >5 min), real HTML5
 * <video> playback, close, re-search, full app restart persistence, zero runtime
 * errors, and 100% original-file SHA-256 invariance.
 *
 * Usage:
 *   node scripts/verify-electron-video-duration-acceptance.mjs [--mode=unpacked]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const unpackedDir = process.env.PV_UNPACKED_DIR || join(repoRoot, 'dist', 'win-unpacked')
const exe = join(unpackedDir, 'Personal Vault.exe')
const ffmpegPath = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const ffprobePath = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const workRoot = join(repoRoot, 'temp', 'video-duration-acceptance')
const samplesDir = join(workRoot, 'samples')
const userDataDir = join(workRoot, 'user-data')

const COLORS = ['0x1d4ed8', '0x0f766e', '0x7c3aed', '0xb45309', '0xbe123c', '0x15803d']

const FIXTURE_SPECS = [
  { name: 'clip_00_30s.mp4', seconds: 30 },
  { name: 'clip_01_60s.mp4', seconds: 60 },
  { name: 'clip_02_299s.mp4', seconds: 299 },
  { name: 'clip_03_300s.mp4', seconds: 300 },
  { name: 'clip_04_301s.mp4', seconds: 301 },
  ...Array.from({ length: 14 }, (_, i) => ({
    name: `clip_${String(5 + i).padStart(2, '0')}_${305 + i * 5}s.mp4`,
    seconds: 305 + i * 5
  })),
  { name: 'clip_19_600s.mp4', seconds: 600 }
]

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase()
}

function ffprobeDurationMs(filePath) {
  const res = spawnSync(
    ffprobePath,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath
    ],
    { encoding: 'utf8', shell: false }
  )
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for ${filePath}: ${res.stderr}`)
  }
  const secs = Number(res.stdout.trim())
  if (!Number.isFinite(secs) || secs <= 0) {
    throw new Error(`Invalid ffprobe duration for ${filePath}: ${res.stdout}`)
  }
  return Math.round(secs * 1000)
}

function generateFixtures() {
  mkdirSync(samplesDir, { recursive: true })
  const meta = []
  let totalBytes = 0
  for (let i = 0; i < FIXTURE_SPECS.length; i++) {
    const spec = FIXTURE_SPECS[i]
    const outPath = join(samplesDir, spec.name)
    const color = COLORS[i % COLORS.length]
    const res = spawnSync(
      ffmpegPath,
      [
        '-y',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `color=c=${color}:s=160x90:r=1:d=${spec.seconds}`,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '40',
        '-g',
        '60',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        outPath
      ],
      { encoding: 'utf8', shell: false }
    )
    if (res.status !== 0) {
      throw new Error(`ffmpeg generation failed for ${spec.name}: ${res.stderr}`)
    }
    const probedMs = ffprobeDurationMs(outPath)
    if (Math.abs(probedMs - spec.seconds * 1000) > 1500) {
      throw new Error(
        `FFprobe duration mismatch for ${spec.name}: expected ${spec.seconds * 1000}ms, got ${probedMs}ms`
      )
    }
    const st = statSync(outPath)
    totalBytes += st.size
    meta.push({
      name: spec.name,
      path: outPath,
      expectedSeconds: spec.seconds,
      probedDurationMs: probedMs,
      byteSize: st.size,
      mtimeMs: st.mtimeMs,
      sha256: sha256File(outPath)
    })
  }
  console.log(
    `[verify:video-duration] Generated ${meta.length} genuine-duration MP4 fixtures (${(totalBytes / 1024).toFixed(1)} KB total, all FFprobe-verified)`
  )
  return meta
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer()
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
    await new Promise((r) => setTimeout(r, 250))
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
      } else if (d.method === 'Runtime.consoleAPICalled' && d.params?.type === 'error') {
        const text = (d.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
        if (text) errors.push(`console.error: ${text}`)
      }
    }
    ws.onopen = () =>
      res({
        errors,
        send: (method, params = {}, timeoutMs = 45_000) =>
          new Promise((ok, bad) => {
            const msgId = id++
            const timer = setTimeout(() => {
              pending.delete(msgId)
              bad(new Error(`CDP command timed out: ${method}`))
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

async function launchApp(label) {
  const port = await freePort()
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--test-mode',
      `--test-root=${workRoot}`
    ],
    {
      env: {
        ...process.env,
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: workRoot,
        PV_DISABLE_AUTO_UPDATE: '1'
      },
      stdio: 'ignore'
    }
  )
  const page = await waitForPage(port, Date.now() + 25_000)
  const cdp = await connectCdp(page.webSocketDebuggerUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const check = await cdp.send('Runtime.evaluate', {
      expression:
        'Boolean(window.api && window.api.startScan && window.api.searchVideos && window.api.checkVideoIntegrity)',
      returnByValue: true
    })
    if (check.result?.value) return { child, cdp }
    await new Promise((r) => setTimeout(r, 250))
  }
  cdp.close()
  if (child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  throw new Error(`Timed out waiting for window.api bridge (${label})`)
}

async function stopApp(child, cdp) {
  try {
    await cdp.send('Browser.close')
    await new Promise((r) => setTimeout(r, 300))
  } catch {
    /* ignore */
  }
  try {
    cdp.close()
  } catch {
    /* ignore */
  }
  if (child.pid && child.exitCode === null) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  }
  await new Promise((r) => setTimeout(r, 400))
}

async function evalJson(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (res.exceptionDetails) {
    throw new Error(`Renderer evaluation failed: ${res.exceptionDetails.text}`)
  }
  return res.result?.value
}

async function verifyDurationQueries(cdp, fixturesByName, phaseLabel) {
  const queries = [
    { q: 'Videos longer than five minutes', expected: 16 },
    { q: 'Videos shorter than five minutes', expected: 3 },
    { q: 'Videos exactly five minutes', expected: 1 },
    { q: 'Videos at least five minutes', expected: 17 },
    { q: 'Videos between 1 and 5 minutes', expected: 3 }
  ]

  for (const { q, expected } of queries) {
    const page1 = await evalJson(
      cdp,
      `window.api.searchVideos(${JSON.stringify(q)}, { limit: 12, offset: 0, requestId: ${JSON.stringify(`p1-${phaseLabel}-${q}`)} })`
    )
    if (page1.totalCount !== expected) {
      throw new Error(
        `[${phaseLabel}] Query "${q}" expected totalCount=${expected}, got ${page1.totalCount}`
      )
    }
    const collected = [...(page1.matches || [])]
    if (expected > 12) {
      if (!page1.hasMore || page1.matches.length !== 12) {
        throw new Error(
          `[${phaseLabel}] Query "${q}" pagination page 1 invalid: len=${page1.matches.length}, hasMore=${page1.hasMore}`
        )
      }
      const page2 = await evalJson(
        cdp,
        `window.api.searchVideos(${JSON.stringify(q)}, { limit: 12, offset: 12, requestId: ${JSON.stringify(`p2-${phaseLabel}-${q}`)} })`
      )
      collected.push(...(page2.matches || []))
      const uniqueIds = new Set(collected.map((m) => m.fileLocationId))
      if (uniqueIds.size !== expected || page2.hasMore) {
        throw new Error(
          `[${phaseLabel}] Query "${q}" pagination page 2 invalid: unique=${uniqueIds.size}, expected=${expected}, hasMore=${page2.hasMore}`
        )
      }
    }
    for (const m of collected) {
      const fx = fixturesByName.get(m.originalFilename)
      if (!fx) throw new Error(`Unexpected match ${m.originalFilename}`)
      if (typeof m.durationMs !== 'number' || Math.abs(m.durationMs - fx.probedDurationMs) > 1500) {
        throw new Error(
          `[${phaseLabel}] Duration mismatch for ${m.originalFilename}: search=${m.durationMs}ms vs ffprobe=${fx.probedDurationMs}ms`
        )
      }
    }
  }
  console.log(`[verify:video-duration] ${phaseLabel}: all 5 boundary queries + pagination PASSED`)
}

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing unpacked executable: ${exe}`)
  if (!existsSync(ffmpegPath) || !existsSync(ffprobePath)) {
    throw new Error('Missing bundled FFmpeg/FFprobe binaries. Run npm run verify:ffmpeg first.')
  }

  rmSync(workRoot, { recursive: true, force: true })
  mkdirSync(userDataDir, { recursive: true })
  const fixtures = generateFixtures()
  const fixturesByName = new Map(fixtures.map((f) => [f.name, f]))

  let session = await launchApp('initial')
  try {
    // 1. Scan & hash via real Electron IPC
    const startRes = await evalJson(
      session.cdp,
      `window.api.startScan({ roots: ${JSON.stringify([samplesDir])} })`
    )
    if (!startRes?.success || !startRes?.job?.jobId) {
      throw new Error(`startScan failed: ${JSON.stringify(startRes)}`)
    }
    const jobId = startRes.job.jobId
    const scanDeadline = Date.now() + 60_000
    let scanCompleted = false
    while (Date.now() < scanDeadline) {
      const res = await evalJson(
        session.cdp,
        `window.api.getScanJobStatus ? window.api.getScanJobStatus(${JSON.stringify(jobId)}) : window.api.getActiveScanJob()`
      )
      const job = res && typeof res === 'object' && 'job' in res ? res.job : res
      if (job?.status === 'completed') {
        scanCompleted = true
        break
      }
      if (job?.status === 'failed' || job?.status === 'cancelled') {
        throw new Error(`Scan ended with ${job.status}`)
      }
      if (job === null && res && 'job' in res) {
        const active = await evalJson(session.cdp, 'window.api.getActiveScanJob()')
        const activeJob =
          active && typeof active === 'object' && 'job' in active ? active.job : active
        if (!activeJob) {
          const check = await evalJson(
            session.cdp,
            `window.api.getPhotosPage({ offset: 0, limit: 1, mediaKindFilter: 'video' })`
          )
          if ((check?.totalCount ?? 0) >= fixtures.length) {
            scanCompleted = true
            break
          }
        }
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    if (!scanCompleted) {
      throw new Error('Timed out waiting for scan job to complete')
    }

    // 2. Gather cataloged video IDs & run real integrity probe (FFprobe-backed, NO manual duration seeding!)
    const page = await evalJson(
      session.cdp,
      `window.api.getPhotosPage({ offset: 0, limit: 50, mediaKindFilter: 'video' })`
    )
    if ((page?.items?.length ?? 0) !== fixtures.length) {
      throw new Error(
        `Expected ${fixtures.length} cataloged videos, got ${page?.items?.length ?? 0}`
      )
    }
    for (const item of page.items) {
      await evalJson(session.cdp, `window.api.checkVideoIntegrity(${item.id})`)
    }

    // 3. Verify all boundary queries + pagination
    await verifyDurationQueries(session.cdp, fixturesByName, 'before-playback')

    // 4. Open & play one genuine >5-min video via real HTML5 <video> element in renderer
    const longVideo = page.items.find((i) => i.fileName === 'clip_04_301s.mp4')
    if (!longVideo) throw new Error('clip_04_301s.mp4 not found in catalog')
    const playInfo = await evalJson(
      session.cdp,
      `window.api.prepareVideoPlayback({ locationId: ${longVideo.id} })`
    )
    if (!playInfo || playInfo.status !== 'ready' || !playInfo.streamUrl) {
      throw new Error(`prepareVideoPlayback failed: ${JSON.stringify(playInfo)}`)
    }
    const html5Duration = await evalJson(
      session.cdp,
      `new Promise((resolve, reject) => {
         const v = document.createElement('video');
         v.muted = true;
         v.preload = 'metadata';
         v.src = ${JSON.stringify(playInfo.streamUrl)};
         v.style.display = 'none';
         document.body.appendChild(v);
         const timer = setTimeout(() => { v.remove(); reject(new Error('video metadata timeout')); }, 15000);
         v.addEventListener('loadedmetadata', () => {
           clearTimeout(timer);
           const dur = v.duration;
           v.currentTime = 1;
           v.play().catch(() => {}).finally(() => {
             setTimeout(() => { v.pause(); v.remove(); resolve(dur); }, 250);
           });
         }, { once: true });
         v.addEventListener('error', () => {
           clearTimeout(timer);
           v.remove();
           reject(new Error('video element error'));
         }, { once: true });
       })`
    )
    if (typeof html5Duration !== 'number' || html5Duration < 300) {
      throw new Error(`Expected HTML5 video duration >= 300s, got ${html5Duration}`)
    }
    console.log(
      `[verify:video-duration] HTML5 playback verified: clip_04_301s.mp4 duration=${html5Duration.toFixed(2)}s`
    )

    // 5. Re-search immediately after playback
    await verifyDurationQueries(session.cdp, fixturesByName, 'after-playback')
    if (session.cdp.errors.length > 0) {
      throw new Error(`Runtime errors (session 1): ${session.cdp.errors.join('; ')}`)
    }
  } finally {
    await stopApp(session.child, session.cdp)
  }

  // 6. Restart app completely and verify persistence without resetting metadata
  session = await launchApp('after-restart')
  try {
    await verifyDurationQueries(session.cdp, fixturesByName, 'after-restart')
    if (session.cdp.errors.length > 0) {
      throw new Error(`Runtime errors (session 2): ${session.cdp.errors.join('; ')}`)
    }
  } finally {
    await stopApp(session.child, session.cdp)
  }

  // 7. Original-file SHA-256 & mtime invariance
  for (const fx of fixtures) {
    const st = statSync(fx.path)
    if (st.size !== fx.byteSize || st.mtimeMs !== fx.mtimeMs || sha256File(fx.path) !== fx.sha256) {
      throw new Error(`Original file modified: ${fx.name}`)
    }
  }

  const reportPath = join(repoRoot, 'temp', 'video-duration-acceptance-report.json')
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        passed: true,
        fixtureCount: fixtures.length,
        verifiedAtIso: new Date().toISOString(),
        notes:
          'No synthetic identity observations seeded in this duration-only suite; all durations are genuine FFmpeg-encoded MP4s verified by FFprobe and HTML5 video metadata.'
      },
      null,
      2
    )
  )
  rmSync(workRoot, { recursive: true, force: true })
  console.log(
    '[verify:video-duration] PASSED (20 genuine-duration videos, pagination, playback, restart, 0 errors, 100% source invariance)'
  )
}

main().catch((err) => {
  console.error('[verify:video-duration] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
