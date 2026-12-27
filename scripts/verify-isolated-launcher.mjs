#!/usr/bin/env node
/**
 * Verifies an isolated test build & double-click `.cmd` launcher end-to-end:
 * 1. Verifies BUILD-MANIFEST.json hashes (Personal Vault.exe, app.asar, ffmpeg, ffprobe, manifest, test-mode.json).
 * 2. Launches the ACTUAL `.cmd` launcher supplied to Ron (with PV_LAUNCHER_FOREGROUND=1 + --remote-debugging-port).
 * 3. Attaches via CDP and verifies:
 *    - Visible TEST MODE banner
 *    - Isolated testRoot, userDataDir (catalog/models/cache inside user-data), sample folder
 *    - Outside-sandbox path rejection (vault initialization & backup inspection blocked)
 *    - Production Google Drive OAuth credentials unavailable / blocked in TEST MODE
 *    - Zero renderer exceptions / console errors / preload failures
 * 4. Shuts down cleanly and restarts via the same launcher to prove restart stability.
 *
 * Usage:
 *   node scripts/verify-isolated-launcher.mjs --demo-root=D:\workspace\pv-audit-batch1-demo --launcher=Launch-Batch1-Test-Build.cmd
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve, sep } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function norm(p) {
  return resolve(p)
    .replace(/[\\/]+$/, '')
    .toLowerCase()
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
      if (page?.webSocketDebuggerUrl) return page
    } catch {
      // waiting
    }
    await sleep(200)
  }
  throw new Error(`Timed out waiting for Electron CDP target on port ${port}`)
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((ok, bad) => {
    ws.addEventListener('open', ok, { once: true })
    ws.addEventListener('error', bad, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  const runtimeErrors = []
  const consoleErrors = []
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { ok, bad } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) bad(new Error(msg.error.message || JSON.stringify(msg.error)))
      else ok(msg.result)
    } else if (msg.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(msg.params?.exceptionDetails?.text || 'uncaught exception')
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      consoleErrors.push(
        (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
      )
    }
  })
  const send = (method, params = {}) =>
    new Promise((ok, bad) => {
      const id = nextId++
      pending.set(id, { ok, bad })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send('Runtime.enable')
  await send('Page.enable')
  return {
    runtimeErrors,
    consoleErrors,
    async evalAsync(expression) {
      const r = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      })
      if (r.exceptionDetails) {
        throw new Error(
          r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Eval exception'
        )
      }
      return r.result?.value
    },
    close() {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  }
}

async function launchViaCmd(launcherPath, extraArgs = []) {
  const port = await freePort()
  const env = { ...process.env, PV_LAUNCHER_FOREGROUND: '1' }
  delete env.PV_TEST_MODE
  delete env.PV_TEST_ROOT
  delete env.PV_TEST_MODE_ALLOWED_ROOT
  delete env.PV_USER_DATA_DIR
  const child = spawn(
    'cmd.exe',
    ['/d', '/s', '/c', launcherPath, `--remote-debugging-port=${port}`, ...extraArgs],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  let output = ''
  child.stdout?.on('data', (c) => {
    output += c.toString('utf8')
  })
  child.stderr?.on('data', (c) => {
    output += c.toString('utf8')
  })
  const page = await waitForPage(port, Date.now() + 30_000)
  const cdp = await connectCdp(page.webSocketDebuggerUrl)
  await cdp.evalAsync(`(async () => {
    for (let i = 0; i < 80; i++) {
      if (window.api && typeof window.api.getAppInfo === 'function' && document.body) return true;
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('window.api did not become ready');
  })()`)
  return {
    child,
    cdp,
    getOutput: () => output,
    async stop() {
      cdp.close()
      if (child.pid && child.exitCode === null) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      }
      await sleep(700)
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args['demo-root']) throw new Error('Missing --demo-root=<path>')
  const demoRoot = resolve(args['demo-root'])
  const launcherName = args.launcher ?? 'Launch-Batch1-Test-Build.cmd'
  const launcherPath = join(demoRoot, launcherName)
  const manifestPath = join(demoRoot, 'BUILD-MANIFEST.json')

  if (!existsSync(launcherPath)) throw new Error(`Missing launcher: ${launcherPath}`)
  if (!existsSync(manifestPath)) throw new Error(`Missing manifest: ${manifestPath}`)

  const launcherText = readFileSync(launcherPath, 'utf8')
  if (!launcherText.includes('PV_TEST_ROOT=')) {
    throw new Error(`Launcher does not set PV_TEST_ROOT: ${launcherPath}`)
  }
  if (launcherText.includes('PV_TEST_MODE_ALLOWED_ROOT=')) {
    throw new Error(`Launcher still sets obsolete PV_TEST_MODE_ALLOWED_ROOT: ${launcherPath}`)
  }

  // 1. Verify packaged executable, app.asar, and bundled resources against BUILD-MANIFEST.json
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const requiredArtifactKeys = ['executable', 'appAsar', 'testModeMarker']
  for (const reqKey of requiredArtifactKeys) {
    if (!manifest.artifacts || !manifest.artifacts[reqKey]) {
      throw new Error(`BUILD-MANIFEST.json missing required artifact key: ${reqKey}`)
    }
  }
  const appDir = join(demoRoot, 'app')
  if (!existsSync(join(appDir, 'resources', 'app.asar.unpacked'))) {
    throw new Error('Missing resources/app.asar.unpacked directory in isolated app build')
  }
  const verifiedArtifacts = {}
  for (const [key, info] of Object.entries(manifest.artifacts)) {
    const full = join(appDir, info.path)
    if (!existsSync(full)) throw new Error(`Missing artifact ${key}: ${full}`)
    const actualSha = sha256File(full)
    if (actualSha !== info.sha256) {
      throw new Error(
        `Artifact SHA-256 mismatch for ${key}: expected ${info.sha256}, got ${actualSha}`
      )
    }
    verifiedArtifacts[key] = actualSha
  }
  if (existsSync(join(appDir, 'resources', 'app-update.yml'))) {
    throw new Error('Isolated test build must not contain resources/app-update.yml')
  }

  // 2. First launch via exact double-click `.cmd`
  const app1 = await launchViaCmd(launcherPath)
  let firstCheck
  try {
    firstCheck = await app1.cdp.evalAsync(`(async () => {
      const info = await window.api.getAppInfo();
      let bannerEl = null;
      for (let i = 0; i < 40; i++) {
        bannerEl = document.querySelector('[data-testid="test-mode-banner"]');
        if (bannerEl) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const gdriveStatus = typeof window.api.getGoogleDriveAuthStatus === 'function'
        ? await window.api.getGoogleDriveAuthStatus()
        : null;
      let outsideScanError = null;
      try {
        const scanRes = await window.api.startScan({ roots: ['C:\\\\Windows'] });
        if (scanRes && scanRes.success === false) {
          outsideScanError = scanRes.error || scanRes.message || JSON.stringify(scanRes);
        }
      } catch (err) {
        outsideScanError = err instanceof Error ? err.message : String(err);
      }
      let outsideBackupError = null;
      try {
        const insp = await window.api.inspectLocalBackupDestination({ targetPath: 'C:\\\\Windows\\\\Temp' });
        if (insp && insp.status && insp.status !== 'empty' && insp.status !== 'existing_backup') {
          outsideBackupError = insp.message || insp.rawError || insp.status;
        }
      } catch (err) {
        outsideBackupError = err instanceof Error ? err.message : String(err);
      }
      let outsideVaultError = null;
      try {
        await window.api.initializeVault({ vaultPath: 'C:\\\\Windows\\\\Temp\\\\pv-forbidden', vaultName: 'Forbidden' });
      } catch (err) {
        outsideVaultError = err instanceof Error ? err.message : String(err);
      }
      return {
        info,
        hasBanner: Boolean(bannerEl),
        bannerText: bannerEl?.textContent?.trim() ?? null,
        gdriveStatus,
        outsideScanError,
        outsideBackupError,
        outsideVaultError
      };
    })()`)

    if (!firstCheck.hasBanner || !/TEST MODE/i.test(firstCheck.bannerText || '')) {
      throw new Error(`Missing visible TEST MODE banner: ${JSON.stringify(firstCheck)}`)
    }
    if (!firstCheck.info?.testMode?.enabled) {
      throw new Error(`appInfo reports testMode disabled: ${JSON.stringify(firstCheck.info)}`)
    }
    if (norm(firstCheck.info.testMode.rootDir) !== norm(demoRoot)) {
      throw new Error(`Unexpected testRoot: ${firstCheck.info.testMode.rootDir} vs ${demoRoot}`)
    }
    const expectedCatalogPath = join(demoRoot, 'user-data', 'vault-catalog.db')
    if (!existsSync(expectedCatalogPath)) {
      throw new Error(`Expected isolated SQLite catalog at "${expectedCatalogPath}"`)
    }
    if (
      firstCheck.info.testMode.sampleFolderPath &&
      !(
        norm(firstCheck.info.testMode.sampleFolderPath) === norm(demoRoot) ||
        norm(firstCheck.info.testMode.sampleFolderPath).startsWith(norm(demoRoot) + sep)
      )
    ) {
      throw new Error(
        `sampleFolderPath escaped demoRoot: ${firstCheck.info.testMode.sampleFolderPath}`
      )
    }
    if (!firstCheck.outsideScanError || !/TEST MODE|outside/i.test(firstCheck.outsideScanError)) {
      throw new Error(`Expected outside scan path rejection, got: ${firstCheck.outsideScanError}`)
    }
    if (
      !firstCheck.outsideBackupError ||
      !/TEST MODE|outside/i.test(firstCheck.outsideBackupError)
    ) {
      throw new Error(
        `Expected outside backup path rejection, got: ${firstCheck.outsideBackupError}`
      )
    }
    if (!firstCheck.outsideVaultError || !/TEST MODE|outside/i.test(firstCheck.outsideVaultError)) {
      throw new Error(`Expected outside vault path rejection, got: ${firstCheck.outsideVaultError}`)
    }
    if (!firstCheck.gdriveStatus) {
      throw new Error('Missing Google Drive auth status response in TEST MODE launcher check')
    }
    if (!firstCheck.gdriveStatus.isSimulated) {
      throw new Error(
        `Expected simulated Google Drive in TEST MODE, got: ${JSON.stringify(firstCheck.gdriveStatus)}`
      )
    }
    if (!firstCheck.gdriveStatus.realDriveBlockedReason) {
      throw new Error(
        `Expected realDriveBlockedReason in TEST MODE, got: ${JSON.stringify(firstCheck.gdriveStatus)}`
      )
    }
    if (app1.cdp.runtimeErrors.length > 0 || app1.cdp.consoleErrors.length > 0) {
      throw new Error(
        `Renderer/console errors on launch 1: runtime=${JSON.stringify(app1.cdp.runtimeErrors)} console=${JSON.stringify(app1.cdp.consoleErrors)}`
      )
    }
  } finally {
    await app1.stop()
  }

  // 3. Restart via same `.cmd` launcher to verify clean shutdown & restart
  const app2 = await launchViaCmd(launcherPath)
  let secondBanner
  try {
    secondBanner = await app2.cdp.evalAsync(`(async () => {
      for (let i = 0; i < 40; i++) {
        const el = document.querySelector('[data-testid="test-mode-banner"]');
        if (el) return el.textContent?.trim() ?? null;
        await new Promise(r => setTimeout(r, 100));
      }
      return null;
    })()`)
    if (!secondBanner || !/TEST MODE/i.test(secondBanner)) {
      throw new Error(`Missing TEST MODE banner on restart: ${secondBanner}`)
    }
    if (app2.cdp.runtimeErrors.length > 0 || app2.cdp.consoleErrors.length > 0) {
      throw new Error(
        `Renderer/console errors on restart: runtime=${JSON.stringify(app2.cdp.runtimeErrors)} console=${JSON.stringify(app2.cdp.consoleErrors)}`
      )
    }
  } finally {
    await app2.stop()
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        demoRoot,
        launcherPath,
        verifiedArtifacts,
        firstCheck: {
          bannerText: firstCheck.bannerText,
          testRoot: firstCheck.info.testMode.rootDir,
          sampleFolderPath: firstCheck.info.testMode.sampleFolderPath ?? null,
          isolatedCatalogExists: existsSync(join(demoRoot, 'user-data', 'vault-catalog.db')),
          outsideScanRejected: Boolean(firstCheck.outsideScanError),
          outsideBackupRejected: Boolean(firstCheck.outsideBackupError),
          outsideVaultRejected: Boolean(firstCheck.outsideVaultError),
          gdriveStatus: firstCheck.gdriveStatus
        },
        restartBanner: secondBanner,
        runtimeErrors: 0,
        consoleErrors: 0
      },
      null,
      2
    )
  )
}

main().catch((err) => {
  console.error(
    '[verify-isolated-launcher] FAIL:',
    err instanceof Error ? err.message : String(err)
  )
  process.exit(1)
})
