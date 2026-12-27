/**
 * Fail-closed publisher Google OAuth verification gate for Personal Vault releases.
 *
 * Ensures production release builds cannot be produced or published without valid
 * build-time Desktop OAuth identifiers, verifies the actual packaged executable
 * reports Google Drive configured with ZERO runtime environment variables, and
 * ensures credential values are never written to release metadata or logs.
 *
 * Usage:
 *   node scripts/verify-release-oauth.mjs --check-env
 *   node scripts/verify-release-oauth.mjs --exe="dist/win-unpacked/Personal Vault.exe" [--expected-version=0.1.4]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function assertReleaseOAuthEnvConfigured(env = process.env) {
  const clientId = (env.PV_GOOGLE_CLIENT_ID ?? '').trim()
  const clientSecret = (env.PV_GOOGLE_CLIENT_SECRET ?? '').trim()
  const issues = []

  if (!clientId) {
    issues.push('PV_GOOGLE_CLIENT_ID is missing or empty')
  } else if (!clientId.endsWith('.apps.googleusercontent.com')) {
    issues.push('PV_GOOGLE_CLIENT_ID does not end with .apps.googleusercontent.com')
  }

  if (!clientSecret) {
    issues.push('PV_GOOGLE_CLIENT_SECRET is missing or empty')
  }

  if (issues.length > 0) {
    throw new Error(`Release Google OAuth gate failed: ${issues.join('; ')}`)
  }
}

export function assertNoOAuthSecretsInReleaseFiles(bundleDir, env = process.env) {
  const secret = (env.PV_GOOGLE_CLIENT_SECRET ?? '').trim()
  const clientId = (env.PV_GOOGLE_CLIENT_ID ?? '').trim()
  const filesToCheck = ['build-manifest.json', 'latest.yml', 'SHA256SUMS.txt', 'app-update.yml']

  for (const fileName of filesToCheck) {
    const filePath = join(bundleDir, fileName)
    if (!existsSync(filePath)) continue
    const content = readFileSync(filePath, 'utf8')
    if (secret && content.includes(secret)) {
      throw new Error(`Refusing release bundle: PV_GOOGLE_CLIENT_SECRET leaked into ${fileName}`)
    }
    if (clientId && content.includes(clientId)) {
      throw new Error(`Refusing release bundle: PV_GOOGLE_CLIENT_ID leaked into ${fileName}`)
    }
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGKILL')
  }
}

export async function verifyPackagedZeroEnvOAuth(exePath, options = {}) {
  const resolvedExe = resolve(exePath)
  if (!existsSync(resolvedExe)) {
    throw new Error(`Packaged executable not found for OAuth verification: ${resolvedExe}`)
  }

  const expectedVersion = options.expectedVersion?.trim() || null
  const secretForLeakCheck = (process.env.PV_GOOGLE_CLIENT_SECRET ?? '').trim()
  const clientIdForLeakCheck = (process.env.PV_GOOGLE_CLIENT_ID ?? '').trim()

  const port = await freePort()
  const profileDir = mkdtempSync(join(tmpdir(), 'pv-oauth-verify-'))
  const cleanEnv = { ...process.env }
  delete cleanEnv.PV_GOOGLE_CLIENT_ID
  delete cleanEnv.PV_GOOGLE_CLIENT_SECRET
  delete cleanEnv.PV_TEST_MODE
  delete cleanEnv.PV_TEST_ROOT

  let child = null
  let ws = null
  try {
    child = spawn(
      resolvedExe,
      [`--user-data-dir=${profileDir}`, `--remote-debugging-port=${port}`],
      {
        env: cleanEnv,
        stdio: 'ignore'
      }
    )
    const exitPromise = new Promise((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal }))
    })

    let page = null
    const targetDeadline = Date.now() + 30000
    while (Date.now() < targetDeadline) {
      if (child.exitCode !== null) {
        throw new Error(`Packaged app exited early (code=${child.exitCode}) during OAuth check`)
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`)
        if (res.ok) {
          const targets = await res.json()
          page = targets.find(
            (t) => t.type === 'page' && typeof t.url === 'string' && t.url.includes('index.html')
          )
          if (page?.webSocketDebuggerUrl) break
        }
      } catch {
        // retry until listener ready
      }
      await sleep(250)
    }
    if (!page?.webSocketDebuggerUrl) {
      throw new Error('Timed out waiting for packaged Electron page target during OAuth check')
    }

    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((r, j) => {
      ws.addEventListener('open', r, { once: true })
      ws.addEventListener('error', j, { once: true })
    })

    let nextId = 1
    const evalJs = (expression) =>
      new Promise((resolveEval, rejectEval) => {
        const id = nextId++
        const onMsg = (ev) => {
          const msg = JSON.parse(String(ev.data))
          if (msg.id === id) {
            ws.removeEventListener('message', onMsg)
            if (msg.error) rejectEval(new Error(JSON.stringify(msg.error)))
            else if (msg.result?.exceptionDetails) {
              rejectEval(
                new Error(
                  msg.result.exceptionDetails.exception?.description ||
                    msg.result.exceptionDetails.text ||
                    'Eval error'
                )
              )
            } else {
              resolveEval(msg.result?.result?.value)
            }
          }
        }
        ws.addEventListener('message', onMsg)
        ws.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true }
          })
        )
      })

    const apiDeadline = Date.now() + 30000
    let ready = false
    while (Date.now() < apiDeadline) {
      ready = await evalJs(
        "Boolean(window.api && typeof window.api.getAppInfo === 'function' && typeof window.api.getGoogleDriveAuthStatus === 'function')"
      )
      if (ready) break
      await sleep(200)
    }
    if (!ready) {
      throw new Error('Timed out waiting for window.api during packaged zero-env OAuth check')
    }

    const appInfo = await evalJs('window.api.getAppInfo()')
    const auth = await evalJs('window.api.getGoogleDriveAuthStatus()')

    if (expectedVersion && appInfo?.version !== expectedVersion) {
      throw new Error(`Expected app version ${expectedVersion}, got ${appInfo?.version}`)
    }
    if (appInfo?.testMode?.enabled === true) {
      throw new Error('Packaged release app unexpectedly launched in TEST MODE')
    }
    if (
      auth?.isConfigured !== true ||
      auth?.isFeatureEnabled !== true ||
      auth?.isSimulated === true
    ) {
      throw new Error(
        `Packaged zero-env Google OAuth check failed: isConfigured=${String(auth?.isConfigured)}, isFeatureEnabled=${String(auth?.isFeatureEnabled)}, isSimulated=${String(auth?.isSimulated)}`
      )
    }

    await evalJs('(() => { window.close(); return true; })()')
    const exitResult = await Promise.race([
      exitPromise,
      sleep(15000).then(() => ({ timeout: true }))
    ])
    if (exitResult.timeout) {
      killTree(child)
    }

    const startupLogPath = join(profileDir, 'startup.log')
    if (existsSync(startupLogPath)) {
      const startupLog = readFileSync(startupLogPath, 'utf8')
      if (secretForLeakCheck && startupLog.includes(secretForLeakCheck)) {
        throw new Error('PV_GOOGLE_CLIENT_SECRET leaked into startup.log')
      }
      if (clientIdForLeakCheck && startupLog.includes(clientIdForLeakCheck)) {
        throw new Error('PV_GOOGLE_CLIENT_ID leaked into startup.log')
      }
    }

    return {
      version: appInfo.version,
      isConfigured: auth.isConfigured,
      isFeatureEnabled: auth.isFeatureEnabled,
      isSimulated: Boolean(auth.isSimulated)
    }
  } finally {
    try {
      ws?.close()
    } catch {
      // ignore
    }
    killTree(child)
    await sleep(300)
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {
      // ignore best-effort temp cleanup
    }
  }
}

function parseCliArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq === -1) out[arg.slice(2)] = 'true'
    else out[arg.slice(2, eq)] = arg.slice(eq + 1)
  }
  return out
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2))
  ;(async () => {
    if (args['check-env'] === 'true') {
      assertReleaseOAuthEnvConfigured(process.env)
      console.log('[PASS] Publisher Google OAuth environment variables are configured.')
      return
    }
    if (args.exe) {
      const summary = await verifyPackagedZeroEnvOAuth(args.exe, {
        expectedVersion: args['expected-version']
      })
      console.log(`[PASS] Packaged zero-env Google OAuth verified: ${JSON.stringify(summary)}`)
      return
    }
    throw new Error(
      'Usage: node scripts/verify-release-oauth.mjs --check-env | --exe=<path> [--expected-version=<v>]'
    )
  })().catch((err) => {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
