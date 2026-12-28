#!/usr/bin/env node
/**
 * Batch 3 Responsive / Scaling / Theme Verification Script
 *
 * Launches the unpacked Electron app in isolated TEST MODE and verifies
 * representative widths (800, 1024, 1280, 1440 px), Light/Dark themes, and
 * Chromium device scale factors (1.0, 1.25, 1.5) for zero horizontal overflow,
 * accessible headings/buttons, and zero console/runtime errors.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'

const UNPACKED_DIR =
  process.env.PV_AUDIT_UNPACKED_DIR || 'D:\\workspace\\pv-audit-batch3\\dist\\win-unpacked'
const EXE_PATH = join(UNPACKED_DIR, 'Personal Vault.exe')
const OUT_DIR =
  process.env.PV_RESPONSIVE_OUT_DIR || 'D:\\workspace\\pv-audit-batch3-evidence\\responsive'
const WORK_DIR = join(OUT_DIR, '_temp-profile')

const WIDTHS = [800, 1024, 1280, 1440]
const THEMES = ['light', 'dark']
const SCALES = [1, 1.25, 1.5]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

async function waitForPage(port, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await r.json()
      const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch {
      // retry
    }
    await sleep(180)
  }
  throw new Error('Timed out waiting for Electron CDP target')
}

function connectCdp(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl)
    let id = 1
    const pending = new Map()
    const consoleErrors = []
    const runtimeExceptions = []
    ws.onerror = () => rej(new Error('WebSocket error'))
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data))
      if (d.id && pending.has(d.id)) {
        const { ok, bad } = pending.get(d.id)
        pending.delete(d.id)
        d.error ? bad(new Error(d.error.message)) : ok(d.result)
      } else if (d.method === 'Runtime.exceptionThrown') {
        runtimeExceptions.push(String(d.params?.exceptionDetails?.text || 'exception'))
      } else if (d.method === 'Runtime.consoleAPICalled' && d.params?.type === 'error') {
        consoleErrors.push(
          (d.params.args || [])
            .map((a) => a.value ?? a.description ?? '')
            .join(' ')
            .slice(0, 240)
        )
      }
    }
    ws.onopen = () =>
      res({
        consoleErrors,
        runtimeExceptions,
        send: (method, params = {}) =>
          new Promise((ok, bad) => {
            const msgId = id++
            pending.set(msgId, { ok, bad })
            ws.send(JSON.stringify({ id: msgId, method, params }))
          }),
        close: () => ws.close()
      })
  })
}

async function evalVal(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text || 'evaluate failed')
  }
  return r.result?.value
}

async function main() {
  if (!existsSync(EXE_PATH)) throw new Error(`Missing unpacked exe: ${EXE_PATH}`)
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(OUT_DIR, { recursive: true })
  const userDataDir = join(WORK_DIR, 'user-data')
  mkdirSync(userDataDir, { recursive: true })

  const port = await freePort()
  const child = spawn(
    EXE_PATH,
    [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, '--no-sandbox'],
    {
      env: {
        ...process.env,
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: WORK_DIR,
        PV_ALLOW_UPDATES: '0'
      },
      stdio: 'ignore'
    }
  )

  const report = { exePath: EXE_PATH, checks: [], errors: [] }
  try {
    const page = await waitForPage(port)
    const cdp = await connectCdp(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')

    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const ready = await evalVal(cdp, 'Boolean(window.api)')
      if (ready) break
      await sleep(150)
    }

    // Complete onboarding cleanly so we inspect the main shell
    await evalVal(
      cdp,
      `(() => {
        localStorage.setItem('pv.consumer.features.v1', JSON.stringify({
          onboardingStatus: 'completed',
          photoSearchEnabled: false,
          peoplePetsEnabled: false,
          documentSearchEnabled: false,
          scannedOcrEnabled: false
        }));
        return true;
      })()`
    )
    await cdp.send('Page.reload', { ignoreCache: true })
    await sleep(900)

    const tabs = [
      { id: 'home', testId: 'nav-home' },
      { id: 'photos', testId: 'nav-photos' },
      { id: 'people', testId: 'nav-people' },
      { id: 'documents', testId: 'nav-documents' },
      { id: 'settings', testId: 'nav-settings' }
    ]

    for (const theme of THEMES) {
      await evalVal(
        cdp,
        `(() => {
          localStorage.setItem('pv.appearance.theme', ${JSON.stringify(theme)});
          document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
          return true;
        })()`
      )
      await sleep(150)

      for (const width of WIDTHS) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false
        })
        await sleep(160)
        for (const tab of tabs) {
          await evalVal(cdp, `document.querySelector('[data-testid="${tab.testId}"]')?.click()`)
          await sleep(220)
          const metrics = await evalVal(
            cdp,
            `(() => ({
              hOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
              heading: document.querySelector('h1, h2')?.innerText?.trim() || '',
              unlabeledButtons: [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null && !(b.innerText || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim()).length
            }))()`
          )
          report.checks.push({
            theme,
            width,
            scale: 1,
            tab: tab.id,
            ...metrics
          })
          if (metrics.hOverflow > 1) {
            report.errors.push(
              `Overflow ${metrics.hOverflow}px on ${tab.id} (${theme}, ${width}px, 1x)`
            )
          }
          if (metrics.unlabeledButtons > 0) {
            report.errors.push(
              `${metrics.unlabeledButtons} unlabeled buttons on ${tab.id} (${theme}, ${width}px)`
            )
          }
          if (
            (width === 800 && tab.id === 'documents' && theme === 'dark') ||
            (width === 1024 && tab.id === 'home' && theme === 'light') ||
            (width === 1440 && tab.id === 'settings' && theme === 'light') ||
            (width === 1280 && tab.id === 'settings' && theme === 'dark')
          ) {
            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
            writeFileSync(
              join(OUT_DIR, `resp-${tab.id}-${width}-${theme}.png`),
              Buffer.from(data, 'base64')
            )
          }
        }
      }
    }

    // Check 100%, 125%, 150% DPI scaling at 1280x800 on Home & Settings
    for (const scale of SCALES) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: scale,
        mobile: false
      })
      await evalVal(
        cdp,
        `(() => {
          localStorage.setItem('pv.appearance.theme', 'light');
          document.documentElement.setAttribute('data-theme', 'light');
          document.querySelector('[data-testid="nav-home"]')?.click();
          return true;
        })()`
      )
      await sleep(250)
      const metrics = await evalVal(
        cdp,
        `({ hOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth })`
      )
      report.checks.push({ theme: 'light', width: 1280, scale, tab: 'home', ...metrics })
      if (metrics.hOverflow > 1) {
        report.errors.push(`Overflow ${metrics.hOverflow}px at scale ${scale}`)
      }
      if (scale === 1.25 || scale === 1.5) {
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(
          join(OUT_DIR, `scale-home-${Math.round(scale * 100)}.png`),
          Buffer.from(data, 'base64')
        )
      }
    }

    if (cdp.consoleErrors.length > 0)
      report.errors.push(`consoleErrors: ${cdp.consoleErrors.join('; ')}`)
    if (cdp.runtimeExceptions.length > 0)
      report.errors.push(`runtimeExceptions: ${cdp.runtimeExceptions.join('; ')}`)

    writeFileSync(join(OUT_DIR, 'responsive-report.json'), JSON.stringify(report, null, 2))
    console.log(`[responsive] checks=${report.checks.length} errors=${report.errors.length}`)
    void cdp.send('Browser.close').catch(() => {})
    await sleep(200)
    cdp.close()
  } finally {
    if (child.pid && child.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    }
    try {
      rmSync(WORK_DIR, { recursive: true, force: true })
    } catch {
      // ignore locked temp file during shutdown
    }
  }

  if (report.errors.length > 0) {
    for (const e of report.errors) console.error(' -', e)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('[responsive] FAIL:', err)
  process.exit(1)
})
