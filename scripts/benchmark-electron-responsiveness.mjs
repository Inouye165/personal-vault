#!/usr/bin/env node
/**
 * Personal Vault — Packaged Electron UI Responsiveness Benchmark (Batch 4, Part B/K)
 *
 * Launches the unpacked Windows Electron app in an isolated temp profile and measures:
 *   - Cold startup time to window.api ready
 *   - Warm restart startup time
 *   - Navigation latency (Home -> People & Pets -> Photos -> Documents -> Favorites -> Settings -> Home)
 *   - IPC round-trip latency (getAppInfo / getVaultStatus / getOnboardingSummary)
 *   - Click acknowledgement latency
 *   - Renderer JS heap & main-process event-loop delay (p50/p95/p99/max)
 *
 * Usage:
 *   node scripts/benchmark-electron-responsiveness.mjs [--output-json=temp/electron-resp.json]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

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
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message))
      else res(msg.result)
    }
  })
  return {
    send: (method, params = {}) =>
      new Promise((res, rej) => {
        const id = ++seq
        pending.set(id, { res, rej })
        ws.send(JSON.stringify({ id, method, params }))
      }),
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

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, max: 0, count: 0 }
  const s = arr.slice().sort((a, b) => a - b)
  const pick = (p) =>
    Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
  return { p50: pick(50), p95: pick(95), p99: pick(99), max: pick(100), count: s.length }
}

async function runElectronSession({ exe, unpackedDir, profileDir, workRoot, fn }) {
  const port = await freePort()
  const t0 = performance.now()
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--test-mode',
      `--test-root=${workRoot}`,
      '--no-sandbox'
    ],
    {
      cwd: unpackedDir,
      env: {
        ...process.env,
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: workRoot,
        PV_TEST_PERF_LOG: '1',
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
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (await evaluate(cdp, 'Boolean(window.api)')) break
      await sleep(50)
    }
    const startupMs = Math.round(performance.now() - t0)
    return await fn(cdp, startupMs)
  } finally {
    cdp?.close()
    killTree(child)
    await sleep(400)
  }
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
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-resp-bench-'))
  const profileDir = join(workRoot, 'profile')
  mkdirSync(profileDir, { recursive: true })

  try {
    const cold = await runElectronSession({
      exe,
      unpackedDir,
      profileDir,
      workRoot,
      fn: async (cdp, startupMs) => {
        // Wait for React to render either onboarding or main nav
        const uiDeadline = Date.now() + 15_000
        while (Date.now() < uiDeadline) {
          const ready = await evaluate(
            cdp,
            `Boolean(document.querySelector('[data-testid="onboarding-explore-first-btn"]') || document.querySelector('[data-testid="nav-home"]'))`
          )
          if (ready) break
          await sleep(50)
        }
        const navDeadline = Date.now() + 10_000
        while (Date.now() < navDeadline) {
          const navReady = await evaluate(
            cdp,
            `Boolean(document.querySelector('[data-testid="nav-people"]'))`
          )
          if (navReady) break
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
        const hasNavPeople = await evaluate(
          cdp,
          `Boolean(document.querySelector('[data-testid="nav-people"]'))`
        )
        if (!hasNavPeople) {
          const diag = await evaluate(
            cdp,
            `JSON.stringify({ url: location.href, testIds: [...document.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')).slice(0, 20) })`
          )
          throw new Error(`Sidebar nav-people did not appear after exiting onboarding: ${diag}`)
        }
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
        const navTargets = [
          'nav-people',
          'nav-photos',
          'nav-documents',
          'nav-favorites',
          'nav-settings',
          'nav-home'
        ]
        const navSamples = []
        const clickAckSamples = []
        // 1 warmup round (discarded) + 5 measured rounds (6 * 5 = 30 samples)
        for (let round = 0; round < 6; round++) {
          const isWarmup = round === 0
          for (const id of navTargets) {
            const res = await evaluate(
              cdp,
              `(async () => {
                const el = document.querySelector('[data-testid="${id}"]');
                if (!el) return { missing: true };
                const t0 = performance.now();
                el.click();
                const ackMs = performance.now() - t0;
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                return { missing: false, ackMs, navMs: performance.now() - t0 };
              })()`
            )
            if (!res || res.missing) {
              throw new Error(`Required navigation target missing: [data-testid="${id}"]`)
            }
            if (!isWarmup) {
              clickAckSamples.push(res.ackMs)
              navSamples.push(res.navMs)
            }
            await sleep(80)
          }
        }
        const heapMB = await evaluate(
          cdp,
          `performance.memory ? Number((performance.memory.usedJSHeapSize / 1048576).toFixed(1)) : 0`
        )
        return { startupMs, ipcSamples, navSamples, clickAckSamples, heapMB }
      }
    })

    const warm = await runElectronSession({
      exe,
      unpackedDir,
      profileDir,
      workRoot,
      fn: async (_cdp, startupMs) => ({ startupMs })
    })

    let mainLoopP95Max = 0
    let mainLoopMax = 0
    const perfLogPath = join(profileDir, 'main-perf.jsonl')
    if (existsSync(perfLogPath)) {
      const lines = readFileSync(perfLogPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l))
      for (const s of lines) {
        if (typeof s.p95Ms === 'number' && s.p95Ms > mainLoopP95Max) mainLoopP95Max = s.p95Ms
        if (typeof s.maxMs === 'number' && s.maxMs > mainLoopMax) mainLoopMax = s.maxMs
      }
    }

    const report = {
      generatedAtIso: new Date().toISOString(),
      sandboxMode: 'no-sandbox (test-mode only)',
      coldStartupMs: cold.startupMs,
      warmStartupMs: warm.startupMs,
      ipcRoundTripMs: stats(cold.ipcSamples),
      clickAckMs: stats(cold.clickAckSamples),
      navigationMs: stats(cold.navSamples),
      rendererHeapMB: cold.heapMB,
      mainProcessEventLoopMs: {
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
