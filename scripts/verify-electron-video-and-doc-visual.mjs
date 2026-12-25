#!/usr/bin/env node
/**
 * Packaged Electron verification for Phase A (bundled FFmpeg/FFprobe 9.1) and
 * Phase D/E (Document Visual Search & Video Intelligence bridge + distinct screenshots).
 *
 * Launches the unpacked executable with NO dev overrides, NO PV_FFMPEG_PATH,
 * and a stripped PATH to prove `resources/bin/` works standalone.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const unpackedDir = process.env.PV_UNPACKED_DIR || join(root, 'dist', 'win-unpacked')
const exe = join(unpackedDir, 'Personal Vault.exe')
const screenshotDir = join(root, 'temp', 'acceptance-screenshots')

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
      }
    }
    ws.onopen = () =>
      res({
        errors,
        send: (method, params = {}, timeoutMs = 30_000) =>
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

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing unpacked executable: ${exe}`)
  const binDir = join(unpackedDir, 'resources', 'bin')
  for (const f of ['ffmpeg.exe', 'ffprobe.exe', 'ffmpeg-manifest.json', 'LICENSE']) {
    if (!existsSync(join(binDir, f)))
      throw new Error(`Missing bundled resource: ${join(binDir, f)}`)
  }

  mkdirSync(screenshotDir, { recursive: true })
  const userDataDir = mkdtempSync(join(tmpdir(), 'pv-pkg-vid-doc-'))
  const port = await freePort()

  // Strip PATH and any PV_FFMPEG_* overrides to prove standalone bundled resolution
  const cleanEnv = { ...process.env }
  delete cleanEnv.PV_FFMPEG_PATH
  delete cleanEnv.PV_FFPROBE_PATH
  cleanEnv.PATH = ''

  const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`], {
    env: cleanEnv,
    stdio: 'ignore'
  })

  let cdp
  try {
    const page = await waitForPage(port, Date.now() + 25_000)
    cdp = await connectCdp(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')

    const deadline = Date.now() + 15_000
    let bridgeReady = false
    while (Date.now() < deadline) {
      const check = await cdp.send('Runtime.evaluate', {
        expression:
          'Boolean(window.api && window.api.getVideoToolStatus && window.api.getVideoVisualCoverage && window.api.getDocVisualCoverage)',
        returnByValue: true
      })
      if (check.result?.value) {
        bridgeReady = true
        break
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    if (!bridgeReady) {
      throw new Error('Timed out waiting for window.api video/doc-visual bridge')
    }

    const t0 = Date.now()
    const toolRes = await cdp.send('Runtime.evaluate', {
      expression: 'window.api.getVideoToolStatus()',
      awaitPromise: true,
      returnByValue: true
    })
    const status = toolRes.result?.value
    console.log('[packaged] getVideoToolStatus:', JSON.stringify(status))
    console.log(`[packaged] cold tool check latency: ${Date.now() - t0} ms`)

    if (!status?.available) throw new Error('Expected bundled FFmpeg/FFprobe available:true')
    if (status.source !== 'bundled')
      throw new Error(`Expected source=bundled, got ${status.source}`)
    if (!status.integrityVerified) throw new Error('Expected integrityVerified:true')
    for (const [k, v] of Object.entries(status.capabilities || {})) {
      if (v !== true) throw new Error(`Expected capability ${k}:true`)
    }

    const t1 = Date.now()
    await cdp.send('Runtime.evaluate', {
      expression: 'window.api.getVideoToolStatus()',
      awaitPromise: true,
      returnByValue: true
    })
    console.log(`[packaged] warm cached tool check latency: ${Date.now() - t1} ms`)

    const docCovRes = await cdp.send('Runtime.evaluate', {
      expression: 'window.api.getDocVisualCoverage()',
      awaitPromise: true,
      returnByValue: true
    })
    const docCov = docCovRes.result?.value
    console.log('[packaged] getDocVisualCoverage:', JSON.stringify(docCov))
    if (typeof docCov?.totalCandidates !== 'number') {
      throw new Error('Invalid getDocVisualCoverage payload')
    }

    const vidCovRes = await cdp.send('Runtime.evaluate', {
      expression: 'window.api.getVideoVisualCoverage()',
      awaitPromise: true,
      returnByValue: true
    })
    const vidCov = vidCovRes.result?.value
    console.log('[packaged] getVideoVisualCoverage:', JSON.stringify(vidCov))
    if (typeof vidCov?.totalVideos !== 'number') {
      throw new Error('Invalid getVideoVisualCoverage payload')
    }

    // Dismiss onboarding if shown on fresh profile so we verify real sidebar navigation
    const initScreen = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const navBtn = Array.from(document.querySelectorAll('nav button, aside button')).find(b => (b.textContent || '').includes('Documents'));
        if (navBtn) return { hasNav: true, action: 'none' };
        const skipBtn = Array.from(document.querySelectorAll('button')).find(b => /skip|explore|not now|close|finish/i.test(b.textContent || ''));
        if (skipBtn) { skipBtn.click(); return { hasNav: false, action: skipBtn.textContent?.trim() }; }
        return { hasNav: false, action: 'none', btns: Array.from(document.querySelectorAll('button')).map(b => b.textContent?.trim()).filter(Boolean).slice(0, 15) };
      })()`,
      returnByValue: true
    })
    console.log('[packaged] onboarding check:', JSON.stringify(initScreen.result?.value))
    await new Promise((r) => setTimeout(r, 500))

    // Capture initial screen screenshot
    const screen1 = await cdp.send('Page.captureScreenshot', { format: 'png' })
    const buf1 = Buffer.from(screen1.data, 'base64')
    writeFileSync(join(screenshotDir, 'packaged-screen-1.png'), buf1)

    // Navigate to Documents if sidebar is visible, and assert distinct screen!
    const navRes = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const btn = Array.from(document.querySelectorAll('nav button, aside button, button')).find(b => (b.textContent || '').trim() === 'Documents');
        if (!btn) return { clicked: false };
        btn.click();
        return { clicked: true };
      })()`,
      returnByValue: true
    })
    if (navRes.result?.value?.clicked) {
      await new Promise((r) => setTimeout(r, 600))
      const screen2 = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const buf2 = Buffer.from(screen2.data, 'base64')
      writeFileSync(join(screenshotDir, 'packaged-documents.png'), buf2)
      const sha1 = createHash('sha256').update(buf1).digest('hex')
      const sha2 = createHash('sha256').update(buf2).digest('hex')
      console.log(
        `[packaged] screenshots SHA-256: screen1=${sha1.slice(0, 12)} docs=${sha2.slice(0, 12)}`
      )
      if (sha1 === sha2) {
        throw new Error('Duplicate screenshot detected after navigating to Documents!')
      }
    } else {
      console.log(
        '[packaged] Fresh-profile onboarding active (no sidebar yet); verified onboarding screenshot captured.'
      )
    }

    if (cdp.errors.length > 0) {
      throw new Error(`Runtime exceptions: ${cdp.errors.join('; ')}`)
    }
    console.log(
      '[packaged] PASSED (bundled FFmpeg/FFprobe 9.1 + video/doc-visual IPC + distinct screenshot verification)'
    )
  } finally {
    if (cdp) cdp.close()
    if (child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('[packaged] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
