#!/usr/bin/env node
/**
 * Personal Vault — Reusable 20-Step Live Backup Acceptance Runner
 *
 * Drives the real packaged Personal Vault executable in an isolated environment
 * (no TEST MODE) against either:
 *   - `--destination-kind local_fs --target-path <authorized-empty-usb-subfolder> [--require-live-target]`
 *   - `--destination-kind google_drive --drive-folder-name <disposable-folder> [--require-live-target]`
 *
 * Safety guarantees:
 * - Blocks production profile/install/updater paths via assertNotProductionPath().
 * - Refuses drive roots or non-empty existing folders for local_fs targets.
 * - Refuses reusing an existing Google Drive folder of the same name.
 * - Never writes recovery keys, OAuth secrets, or tokens to disk, logs, or reports.
 * - Never classifies local fixed-disk dry runs or simulated Drive as live acceptance.
 * - Requires BOTH exitCode === 0 AND JSON ok === true AND schema === 35 on every
 *   Verify-Restored-Integrity.ps1 invocation.
 * - Exits 0 iff evaluateLiveAcceptanceReport(report, ...).ok === true, else exits 1.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, parse, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  assertNoSecretsInReportText,
  assertNotProductionPath,
  assertSafeLocalDestinationPath,
  evaluateLiveAcceptanceReport
} from './lib/live-backup-acceptance-checks.mjs'

const EXPECTED_SCHEMA = 35
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function getArg(name, fallback = null) {
  const idx = process.argv.indexOf(name)
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1]
  const prefix = `${name}=`
  const match = process.argv.find((a) => a.startsWith(prefix))
  return match ? match.slice(prefix.length) : fallback
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function maskEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return null
  const [local, domain] = email.split('@')
  return `${local.slice(0, 1)}***@${domain}`
}

function generateRecoverySecret() {
  const raw = randomBytes(15).toString('hex').toUpperCase()
  const groups = raw.match(/.{1,5}/g) || [raw]
  return `PVK-${groups.join('-')}`
}

function resolveCommitMetadata(kitRoot) {
  let appCommitSha = getArg('--app-commit-sha')
  let toolingCommitSha = getArg('--tooling-commit-sha')
  const envManifestPath = join(kitRoot, 'ENVIRONMENT-MANIFEST.json')
  if (existsSync(envManifestPath)) {
    try {
      const m = JSON.parse(readFileSync(envManifestPath, 'utf8'))
      if (!appCommitSha && typeof m.applicationCommitSha === 'string') {
        appCommitSha = m.applicationCommitSha
      }
      if (!toolingCommitSha && typeof m.verificationToolingCommitSha === 'string') {
        toolingCommitSha = m.verificationToolingCommitSha
      }
    } catch {
      // ignore malformed manifest metadata fallback
    }
  }
  const gitHead = (() => {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' })
    return r.status === 0 ? r.stdout.trim() : null
  })()
  return {
    appCommitSha: appCommitSha || gitHead || 'unknown',
    toolingCommitSha: toolingCommitSha || gitHead || 'unknown'
  }
}

function inspectWindowsVolumeReadOnly(targetAbsPath) {
  const driveMatch = /^([A-Za-z]):/.exec(targetAbsPath)
  if (!driveMatch) return null
  const letter = driveMatch[1].toUpperCase()
  const ps = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$v = Get-Volume -DriveLetter '${letter}' -ErrorAction SilentlyContinue; if ($v) { [ordered]@{ driveLetter='${letter}:'; fileSystemLabel=$v.FileSystemLabel; fileSystem=$v.FileSystem; driveType=[string]$v.DriveType; size=$v.Size; sizeRemaining=$v.SizeRemaining } | ConvertTo-Json -Compress }`
    ],
    { encoding: 'utf8' }
  )
  if (ps.status !== 0 || !(ps.stdout || '').trim()) return null
  try {
    return JSON.parse(ps.stdout.trim())
  } catch {
    return null
  }
}

function getTreeBytes(rootDir) {
  if (!existsSync(rootDir)) return 0
  let total = 0
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) total += statSync(abs).size
    }
  }
  walk(rootDir)
  return total
}

function snapshotSources(sourcesRoot, manifest) {
  const map = new Map()
  for (const fx of manifest.files) {
    const abs = join(sourcesRoot, fx.relativePath)
    assert(existsSync(abs), `Missing synthetic fixture: ${fx.relativePath}`)
    const st = statSync(abs)
    const sha = sha256File(abs)
    assert(st.size === fx.byteSize, `Size mismatch vs manifest for ${fx.relativePath}`)
    assert(
      sha === String(fx.sha256).toLowerCase(),
      `SHA-256 mismatch vs manifest for ${fx.relativePath}`
    )
    map.set(fx.relativePath, {
      size: st.size,
      sha256: sha,
      mtimeMs: st.mtimeMs,
      birthtimeMs: st.birthtimeMs
    })
  }
  return map
}

function verifySourcesUnchanged(sourcesRoot, manifest, baseline) {
  let mismatches = 0
  for (const fx of manifest.files) {
    const prev = baseline.get(fx.relativePath)
    const abs = join(sourcesRoot, fx.relativePath)
    if (!prev || !existsSync(abs)) {
      mismatches += 1
      continue
    }
    const st = statSync(abs)
    const sha = sha256File(abs)
    if (
      st.size !== prev.size ||
      sha !== prev.sha256 ||
      Math.abs(st.mtimeMs - prev.mtimeMs) > 0.5 ||
      Math.abs(st.birthtimeMs - prev.birthtimeMs) > 0.5
    ) {
      mismatches += 1
    }
  }
  return { totalVerified: manifest.files.length, mismatches }
}

function inspectVaultCatalogAndDedup(profileDir, vaultDir) {
  const dbPath = join(profileDir, 'vault-catalog.db')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const fileLocations = Number(db.prepare('SELECT COUNT(*) AS c FROM file_locations').get().c)
    const vaultCopies = db.prepare('SELECT * FROM vault_copies').all()
    let deduplicatedGroups = 0
    let duplicateSidecarSources = []
    for (const vc of vaultCopies) {
      const absPayload = join(vaultDir, vc.relative_path)
      const absManifest = join(vaultDir, vc.manifest_relative_path)
      assert(existsSync(absPayload), `Missing vault payload: ${vc.relative_path}`)
      assert(existsSync(absManifest), `Missing vault manifest: ${vc.manifest_relative_path}`)
      const sidecar = JSON.parse(readFileSync(absManifest, 'utf8'))
      if (Array.isArray(sidecar.sources) && sidecar.sources.length > 1) {
        deduplicatedGroups += 1
        duplicateSidecarSources = sidecar.sources.map((s) => s.fileName).sort()
      }
    }
    return {
      fileLocations,
      uniquePayloads: vaultCopies.length,
      deduplicatedGroups,
      duplicateSidecarSources
    }
  } finally {
    db.close()
  }
}

function runVerifyRestoredIntegrityPs1({
  verifierPs1,
  profileDir,
  vaultDir,
  manifestPath,
  sourcesRoot,
  stage
}) {
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      verifierPs1,
      '-RestoredProfileDir',
      profileDir,
      '-RestoredVaultDir',
      vaultDir,
      '-ManifestPath',
      manifestPath,
      '-SourcesRoot',
      sourcesRoot,
      '-SnapshotStage',
      stage,
      '-ExpectedSchema',
      String(EXPECTED_SCHEMA)
    ],
    { encoding: 'utf8' }
  )
  let parsed
  try {
    parsed = JSON.parse((r.stdout || '').trim())
  } catch {
    parsed = null
  }
  return {
    exitCode: r.status,
    jsonOk: parsed?.ok === true,
    actualSchema: parsed?.actualSchema ?? null,
    integrity: parsed?.integrity ?? null,
    foreignKeyViolations: parsed?.foreignKeyViolations ?? null,
    errorCount: Array.isArray(parsed?.errors) ? parsed.errors.length : 1,
    stderr: r.status !== 0 ? String(r.stderr || '').slice(0, 500) : ''
  }
}

function isContainedInside(parentDir, childPath) {
  const rel = relative(resolve(parentDir), resolve(childPath))
  return rel !== '' && !rel.startsWith('..') && !parse(rel).root
}

async function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => res(addr.port))
    })
    srv.on('error', rej)
  })
}

async function waitForCdpTarget(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (resp.ok) {
        const targets = await resp.json()
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) return page
      }
    } catch {
      // retry
    }
    await sleep(200)
  }
  throw new Error(`Timed out waiting for CDP target on port ${port}`)
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  const runtimeErrors = []
  const consoleErrors = []
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
      else res(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(msg.params?.exceptionDetails?.text || 'Runtime exception')
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      consoleErrors.push(
        (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
      )
    }
  })
  const call = (method, params = {}) =>
    new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) return rej(new Error(`WS closed: ${method}`))
      const id = nextId++
      pending.set(id, { res, rej })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await call('Runtime.enable')
  const evaluate = async (expression) => {
    const out = await call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
    }
    return out.result?.value
  }
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    } catch {
      // ignore
    }
  }
  return { evaluate, runtimeErrors, consoleErrors, close }
}

function stopTree(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
}

async function closeGracefully(proc, cdp, timeoutMs = 8000) {
  if (cdp && proc && proc.exitCode === null) {
    try {
      await cdp.evaluate(`(() => { window.close(); return true; })()`)
    } catch {
      // ignore
    }
  }
  cdp?.close()
  if (proc && proc.exitCode === null) {
    const dl = Date.now() + timeoutMs
    while (Date.now() < dl && proc.exitCode === null) await sleep(150)
  }
  stopTree(proc)
}

async function launchElectron(exePath, cwd, userDataDir, env) {
  const port = await getFreePort()
  const proc = spawn(
    exePath,
    [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, '--no-sandbox'],
    { cwd, env, stdio: 'ignore' }
  )
  const target = await waitForCdpTarget(port)
  const cdp = await connectCdp(target.webSocketDebuggerUrl)
  await cdp.evaluate(`(async () => {
    for (let i = 0; i < 60; i++) {
      if (window.api && typeof window.api.getAppInfo === 'function' && typeof window.api.startBackup === 'function') return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('Timed out waiting for window.api');
  })()`)
  return { proc, cdp }
}

async function waitForJob(evaluate, expr, label, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const j = await evaluate(expr)
    if (j && ['completed', 'failed', 'cancelled', 'interrupted', 'abandoned'].includes(j.status)) {
      return j
    }
    await sleep(250)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function main() {
  const kitRootArg = getArg('--kit-root')
  const destinationKind = getArg('--destination-kind')
  const targetPathArg = getArg('--target-path')
  const driveFolderName = getArg('--drive-folder-name')
  const reportPathArg = getArg('--report-path')
  const resetClean = process.argv.includes('--reset-clean')
  const requireLiveTarget = process.argv.includes('--require-live-target')

  const kitRoot = assertNotProductionPath(kitRootArg, '--kit-root')
  assert(existsSync(kitRoot), `Valid --kit-root directory is required: ${kitRoot}`)
  assert(
    destinationKind === 'local_fs' || destinationKind === 'google_drive',
    '--destination-kind must be local_fs or google_drive'
  )
  const reportPath = assertNotProductionPath(reportPathArg, '--report-path')
  let safeLocalTargetAbs = null
  if (destinationKind === 'local_fs') {
    safeLocalTargetAbs = assertSafeLocalDestinationPath(targetPathArg)
  } else {
    assert(
      typeof driveFolderName === 'string' && driveFolderName.trim().length > 0,
      'Explicit --drive-folder-name is required for google_drive'
    )
  }

  const exePath = join(kitRoot, 'app', 'Personal Vault.exe')
  const profileDir = assertNotProductionPath(join(kitRoot, 'profile'), 'profileDir')
  const vaultDir = assertNotProductionPath(join(kitRoot, 'vault'), 'vaultDir')
  const tempDir = assertNotProductionPath(join(kitRoot, 'temp'), 'tempDir')
  const restoreRoot = assertNotProductionPath(join(kitRoot, 'restore-targets'), 'restoreRoot')
  const sourcesRoot = join(kitRoot, 'synthetic-sources')
  const manifestPath = join(kitRoot, 'SOURCE-SHA256-MANIFEST.json')
  const verifierPs1 = join(kitRoot, 'Verify-Restored-Integrity.ps1')
  const { appCommitSha, toolingCommitSha } = resolveCommitMetadata(kitRoot)

  if (resetClean) {
    for (const d of [profileDir, vaultDir, tempDir, restoreRoot]) {
      assert(isContainedInside(kitRoot, d), `Unsafe reset path: ${d}`)
      if (existsSync(d)) rmSync(d, { recursive: true, force: true })
    }
  }
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(tempDir, { recursive: true })
  mkdirSync(restoreRoot, { recursive: true })
  mkdirSync(dirname(reportPath), { recursive: true })

  const env = { ...process.env }
  delete env.PV_TEST_MODE
  delete env.PV_TEST_ROOT
  delete env.PV_UPDATE_FEED_URL
  delete env.PV_UPDATE_FEED_TOKEN
  delete env.GH_TOKEN
  env.PV_DISABLE_AUTO_UPDATE = '1'
  env.PV_RESTORED_LIBRARIES_ROOT = restoreRoot
  env.TEMP = tempDir
  env.TMP = tempDir
  if (destinationKind === 'local_fs') {
    delete env.PV_GOOGLE_CLIENT_ID
    delete env.PV_GOOGLE_CLIENT_SECRET
    env.PV_ENABLE_GOOGLE_DRIVE_BACKUP = '0'
  } else {
    delete env.PV_ENABLE_GOOGLE_DRIVE_BACKUP
  }

  const recoverySecret = generateRecoverySecret()
  const wrongSecret = 'PVK-WRONG-00000-00000-00000'
  const forbiddenSecrets = [recoverySecret, wrongSecret]
  if (process.env.PV_GOOGLE_CLIENT_SECRET) {
    forbiddenSecrets.push(process.env.PV_GOOGLE_CLIENT_SECRET)
  }

  const report = {
    ok: false,
    qualifiesForLiveAcceptance: false,
    generatedAtIso: new Date().toISOString(),
    destinationKind,
    storageClassification:
      destinationKind === 'google_drive' ? 'simulated_google_drive' : 'local_fixed_disk_dry_run',
    targetStorage: null,
    requireLiveTarget,
    kitRoot,
    applicationCommitSha: appCommitSha,
    verificationToolingCommitSha: toolingCommitSha,
    schemaVersion: EXPECTED_SCHEMA,
    steps: []
  }

  const runStep = async (id, fn) => {
    const t0 = Date.now()
    try {
      const detail = await fn()
      report.steps.push({ id, status: 'PASS', durationMs: Date.now() - t0, detail })
      console.log(`[PASS] ${id}${detail ? ` — ${detail}` : ''}`)
    } catch (err) {
      const safeMsg = String(err?.message || err)
      report.steps.push({ id, status: 'FAIL', durationMs: Date.now() - t0, detail: safeMsg })
      console.error(`[FAIL] ${id} — ${safeMsg}`)
      throw err
    }
  }

  let mainApp = null
  let restoreApp = null

  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    let baselineSources = null
    let vaultId = null
    let dest = null
    let repoLocator = null
    let job1 = null
    let job2 = null
    let initialPhysicalBytes = null
    let incrementalPhysicalBytes = null

    const restoreInitP = join(restoreRoot, 'restore-initial', 'profile')
    const restoreInitV = join(restoreRoot, 'restore-initial', 'vault')
    const restoreIncP = join(restoreRoot, 'restore-incremental', 'profile')
    const restoreIncV = join(restoreRoot, 'restore-incremental', 'vault')
    const restoreRecheckP = join(restoreRoot, 'restore-initial-recheck', 'profile')
    const restoreRecheckV = join(restoreRoot, 'restore-initial-recheck', 'vault')
    const restoreWrongP = join(restoreRoot, 'restore-wrong-key-check', 'profile')
    const restoreWrongV = join(restoreRoot, 'restore-wrong-key-check', 'vault')

    // 1. Clean isolated starting state
    await runStep('01_clean_starting_state', async () => {
      assert(
        !existsSync(join(kitRoot, 'app', 'resources', 'app-update.yml')),
        'app-update.yml must be absent'
      )
      assert(
        !existsSync(join(kitRoot, 'app', 'resources', 'test-mode.json')),
        'test-mode.json must be absent'
      )
      mainApp = await launchElectron(exePath, kitRoot, profileDir, env)
      const state = await mainApp.cdp.evaluate(`(async () => ({
        appInfo: await window.api.getAppInfo(),
        updateState: await window.api.getUpdateState(),
        updateCheck: await window.api.checkForUpdates(),
        gdrive: await window.api.getGoogleDriveAuthStatus(),
        dests: await window.api.listBackupDestinations(),
        jobs: await window.api.listBackupJobs(),
        vault: await window.api.getVaultStatus()
      }))()`)
      assert(state.appInfo?.testMode?.enabled !== true, 'TEST MODE must be disabled for live kit')
      assert(state.updateState?.configured === false, 'Updates must be disabled')
      assert(state.updateCheck?.accepted === false, 'Update check must be rejected')
      assert(
        state.vault?.itemCount === 0,
        `Expected clean catalog (0 items), got ${state.vault?.itemCount}`
      )
      assert((state.dests || []).length === 0, 'Expected 0 configured backup destinations')
      assert((state.jobs?.items || []).length === 0, 'Expected 0 backup jobs')
      assert(
        state.gdrive?.isSimulated !== true,
        'Live kit must never report simulated Google Drive'
      )
      if (destinationKind === 'google_drive') {
        assert(
          state.gdrive?.isConfigured === true,
          'PV_GOOGLE_CLIENT_ID not configured for live Google Drive'
        )
      } else {
        assert(
          state.gdrive?.isFeatureEnabled === false,
          'Google Drive must be disabled for USB kit'
        )
      }
      report.oauth = {
        status: state.gdrive?.status || 'disabled',
        isSimulated: Boolean(state.gdrive?.isSimulated),
        accountMasked: maskEmail(state.gdrive?.accountEmail)
      }
      return `testMode=false, updates=false, catalogItems=0, gdriveConfigured=${Boolean(state.gdrive?.isConfigured)}`
    })

    // 2. Validate synthetic fixture hashes
    await runStep('02_validate_synthetic_fixtures', async () => {
      assert(
        manifest.files.length === 9,
        `Expected 9 synthetic fixtures, got ${manifest.files.length}`
      )
      baselineSources = snapshotSources(sourcesRoot, manifest)
      return `Verified ${baselineSources.size}/9 synthetic fixtures match SOURCE-SHA256-MANIFEST.json`
    })

    // 3. Import the 7 initial synthetic files
    await runStep('03_import_initial_seven_files', async () => {
      const initRes = await mainApp.cdp.evaluate(
        `window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Live Acceptance Vault' })`
      )
      vaultId = initRes?.vault?.vaultId
      assert(vaultId, 'Failed to initialize isolated vault')
      const scanStart = await mainApp.cdp.evaluate(
        `window.api.startScan({ roots: [${JSON.stringify(join(sourcesRoot, 'initial'))}] })`
      )
      assert(scanStart?.success !== false, 'Initial scan start failed')
      const scanDone = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getActiveScanJob().then(r => r?.job || window.api.getLatestScanJob().then(l => l?.job))`,
        'initial scan'
      )
      assert(scanDone.status === 'completed', `Initial scan ended with ${scanDone.status}`)
      await mainApp.cdp.evaluate(
        `window.api.startImport({ vaultId: ${JSON.stringify(vaultId)}, selection: 'all_unimported' })`
      )
      const impDone = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getActiveImportJob().then(r => r?.job || window.api.getLatestImportJob().then(l => l?.job))`,
        'initial import'
      )
      assert(impDone.status === 'completed', `Initial import ended with ${impDone.status}`)
      return `Imported initial batch into vaultId=${vaultId}`
    })

    // 4. Confirm 6 unique stored payloads and duplicate provenance
    await runStep('04_confirm_six_unique_payloads_and_dedup', async () => {
      const st = inspectVaultCatalogAndDedup(profileDir, vaultDir)
      assert(st.fileLocations === 7, `Expected 7 file_locations, got ${st.fileLocations}`)
      assert(st.uniquePayloads === 6, `Expected 6 unique payloads, got ${st.uniquePayloads}`)
      assert(st.deduplicatedGroups === 1, `Expected 1 dedup group, got ${st.deduplicatedGroups}`)
      assert(
        st.duplicateSidecarSources.includes('synth_sunrise.jpg') &&
          st.duplicateSidecarSources.includes('synth_sunrise_duplicate.jpg'),
        `Unexpected dedup sources: ${JSON.stringify(st.duplicateSidecarSources)}`
      )
      report.initialVaultState = {
        fileLocations: st.fileLocations,
        uniquePayloads: st.uniquePayloads,
        deduplicatedGroups: st.deduplicatedGroups
      }
      return `7 file_locations, 6 unique payloads, 1 dedup group (${st.duplicateSidecarSources.join(' + ')})`
    })

    // 5. Create encrypted initial backup
    await runStep('05_create_encrypted_initial_backup', async () => {
      if (destinationKind === 'local_fs') {
        const targetAbs = safeLocalTargetAbs
        const volInfo = inspectWindowsVolumeReadOnly(targetAbs)
        const usbList = await mainApp.cdp.evaluate(
          `window.api.listUsbDrives({ forceRefresh: true })`
        )
        const targetLetter = volInfo?.driveLetter?.toUpperCase() || null
        const matchedUsb = (usbList?.drives || []).find(
          (d) =>
            String(d.driveLetter || '')
              .replace(/[\\/]+$/, '')
              .toUpperCase() === targetLetter
        )
        const isConfirmedUsb = Boolean(
          matchedUsb || (volInfo && String(volInfo.driveType).toLowerCase() === 'removable')
        )
        report.storageClassification = isConfirmedUsb ? 'physical_usb' : 'local_fixed_disk_dry_run'
        if (requireLiveTarget && !isConfirmedUsb) {
          throw new Error(
            `Refusing live USB classification for non-removable path '${targetAbs}' (driveType=${volInfo?.driveType ?? 'unknown'})`
          )
        }
        mkdirSync(targetAbs, { recursive: true })
        const inspect = await mainApp.cdp
          .evaluate(`window.api.inspectCopyFolder({ folderPath: ${JSON.stringify(targetAbs)} })`)
          .catch(() => null)
        report.targetStorage = {
          driveLetter: volInfo?.driveLetter ?? null,
          volumeLabel: volInfo?.fileSystemLabel ?? matchedUsb?.volumeLabel ?? null,
          friendlyName: matchedUsb?.friendlyName ?? null,
          busType: matchedUsb?.busType ?? volInfo?.driveType ?? null,
          fileSystem: volInfo?.fileSystem ?? null,
          isRemovableStorage: inspect?.isRemovableStorage ?? (isConfirmedUsb ? 'yes' : 'no')
        }
        dest = await mainApp.cdp.evaluate(`window.api.configureBackupDestination({
          name: ${JSON.stringify(isConfirmedUsb ? 'USB Live Acceptance' : 'Local Dry-Run Acceptance')},
          kind: 'local_fs',
          targetPath: ${JSON.stringify(targetAbs)},
          createDirectory: true,
          encryptionMode: 'aes-256-gcm-v1'
        })`)
        repoLocator = { destinationKind: 'local_fs', backupRepoDir: targetAbs }
      } else {
        const connected = await mainApp.cdp.evaluate(`window.api.connectGoogleDrive()`)
        assert(connected?.status === 'connected', `OAuth connect failed: ${connected?.status}`)
        assert(connected?.isSimulated !== true, 'Google Drive unexpectedly simulated')
        report.storageClassification = 'live_google_drive'
        report.oauth = {
          status: connected.status,
          isSimulated: false,
          accountMasked: maskEmail(connected.accountEmail)
        }
        const existingFolders = await mainApp.cdp.evaluate(`window.api.listGoogleDriveFolders({})`)
        const collision = (existingFolders || []).find(
          (f) => String(f?.name || '').toLowerCase() === driveFolderName.trim().toLowerCase()
        )
        assert(
          !collision,
          `Refusing to reuse existing Google Drive folder '${driveFolderName}' (will not overwrite existing cloud data)`
        )
        const folder = await mainApp.cdp.evaluate(
          `window.api.createGoogleDriveFolder({ name: ${JSON.stringify(driveFolderName.trim())} })`
        )
        assert(folder?.id, 'Failed to create disposable Google Drive folder')
        const access = await mainApp.cdp.evaluate(
          `window.api.verifyGoogleDriveDestinationAccess({ folderId: ${JSON.stringify(folder.id)} })`
        )
        assert(
          access?.accessible === true,
          `Drive folder not accessible: ${JSON.stringify(access)}`
        )
        report.targetStorage = {
          folderName: driveFolderName.trim(),
          driveType: 'google_drive_live'
        }
        dest = await mainApp.cdp.evaluate(`window.api.configureBackupDestination({
          name: 'Google Drive Live Acceptance',
          kind: 'google_drive',
          targetPath: ${JSON.stringify(folder.id)},
          encryptionMode: 'aes-256-gcm-v1'
        })`)
        repoLocator = { destinationKind: 'google_drive', driveFolderId: folder.id }
      }
      assert(dest?.id, 'Failed to configure backup destination')

      const start1 = await mainApp.cdp.evaluate(
        `window.api.startBackup({ destinationId: ${JSON.stringify(dest.id)}, recoverySecret: ${JSON.stringify(recoverySecret)} })`
      )
      job1 = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getBackupJob(${JSON.stringify(start1.id)})`,
        'initial encrypted backup',
        240000
      )
      assert(
        job1.status === 'completed',
        `Initial backup failed: ${job1.errorMessage || job1.status}`
      )
      repoLocator.expectedRepositoryId = job1.repositoryId
      if (destinationKind === 'local_fs') {
        initialPhysicalBytes = getTreeBytes(repoLocator.backupRepoDir)
      }
      return `classification=${report.storageClassification}, snapshotId=${job1.snapshotId}, writtenChunks=${job1.writtenChunkCount}, storedBytes=${job1.totalStoredBytes}`
    })

    // 6. Verify initial backup
    await runStep('06_verify_initial_backup', async () => {
      const v1 = await mainApp.cdp.evaluate(
        `window.api.verifyRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job1.snapshotId,
          recoverySecret
        })})`
      )
      assert(
        v1?.schemaVersion === EXPECTED_SCHEMA,
        `Expected schema ${EXPECTED_SCHEMA}, got ${v1?.schemaVersion}`
      )
      assert(v1?.hasVault === true, 'Initial backup verify reported hasVault !== true')
      return `schemaVersion=${v1.schemaVersion}, verifiedFileCount=${v1.verifiedFileCount}, verifiedObjectCount=${v1.verifiedObjectCount}`
    })

    // 7. Restore initial snapshot into new empty location
    await runStep('07_restore_initial_snapshot', async () => {
      mkdirSync(restoreInitP, { recursive: true })
      mkdirSync(restoreInitV, { recursive: true })
      const r1 = await mainApp.cdp.evaluate(
        `window.api.restoreRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job1.snapshotId,
          targetProfileDir: restoreInitP,
          targetVaultDir: restoreInitV,
          recoverySecret
        })})`
      )
      assert(
        r1?.verifiedFileCount >= 6,
        `Unexpected initial restore count: ${r1?.verifiedFileCount}`
      )
      return `verifiedFileCount=${r1.verifiedFileCount}`
    })

    // 8. Run hardened integrity verifier with SnapshotStage Initial
    await runStep('08_verify_initial_restored_integrity', async () => {
      const vr = runVerifyRestoredIntegrityPs1({
        verifierPs1,
        profileDir: restoreInitP,
        vaultDir: restoreInitV,
        manifestPath,
        sourcesRoot,
        stage: 'Initial'
      })
      report.initialRestoreVerify = vr
      assert(
        vr.exitCode === 0 && vr.jsonOk === true && vr.actualSchema === EXPECTED_SCHEMA,
        `Initial restore verify failed: ${JSON.stringify(vr)}`
      )
      return `exitCode=0, ok=true, schema=${vr.actualSchema}`
    })

    // 9. Import the 2 incremental additions
    await runStep('09_import_two_incremental_additions', async () => {
      const scanStart = await mainApp.cdp.evaluate(
        `window.api.startScan({ roots: [${JSON.stringify(join(sourcesRoot, 'incremental-additions'))}] })`
      )
      assert(scanStart?.success !== false, 'Incremental scan start failed')
      const scanDone = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getActiveScanJob().then(r => r?.job || window.api.getLatestScanJob().then(l => l?.job))`,
        'incremental scan'
      )
      assert(scanDone.status === 'completed', `Incremental scan ended with ${scanDone.status}`)
      await mainApp.cdp.evaluate(
        `window.api.startImport({ vaultId: ${JSON.stringify(vaultId)}, selection: 'all_unimported' })`
      )
      const impDone = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getActiveImportJob().then(r => r?.job || window.api.getLatestImportJob().then(l => l?.job))`,
        'incremental import'
      )
      assert(impDone.status === 'completed', `Incremental import ended with ${impDone.status}`)
      return 'Imported 2 incremental synthetic fixtures'
    })

    // 10. Confirm 9 source files and 8 unique stored payloads
    await runStep('10_confirm_nine_sources_eight_unique_payloads', async () => {
      const st = inspectVaultCatalogAndDedup(profileDir, vaultDir)
      assert(st.fileLocations === 9, `Expected 9 file_locations, got ${st.fileLocations}`)
      assert(st.uniquePayloads === 8, `Expected 8 unique payloads, got ${st.uniquePayloads}`)
      report.incrementalVaultState = {
        fileLocations: st.fileLocations,
        uniquePayloads: st.uniquePayloads
      }
      return '9 file_locations, 8 unique payloads'
    })

    // 11. Create and verify incremental backup
    await runStep('11_create_and_verify_incremental_backup', async () => {
      const start2 = await mainApp.cdp.evaluate(
        `window.api.startBackup({ destinationId: ${JSON.stringify(dest.id)}, recoverySecret: ${JSON.stringify(recoverySecret)} })`
      )
      job2 = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getBackupJob(${JSON.stringify(start2.id)})`,
        'incremental encrypted backup',
        240000
      )
      assert(
        job2.status === 'completed',
        `Incremental backup failed: ${job2.errorMessage || job2.status}`
      )
      const v2 = await mainApp.cdp.evaluate(
        `window.api.verifyRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job2.snapshotId,
          recoverySecret
        })})`
      )
      assert(
        v2?.schemaVersion === EXPECTED_SCHEMA,
        `Expected schema ${EXPECTED_SCHEMA}, got ${v2?.schemaVersion}`
      )
      return `snapshotId=${job2.snapshotId}, verifiedFileCount=${v2.verifiedFileCount}`
    })

    // 12. Confirm unchanged payload reuse and report storage growth
    await runStep('12_confirm_payload_reuse_and_storage_growth', async () => {
      assert(
        job2.reusedChunkCount > 0,
        `Expected reusedChunkCount > 0, got ${job2.reusedChunkCount}`
      )
      assert(
        job2.writtenChunkCount > 0,
        `Expected writtenChunkCount > 0, got ${job2.writtenChunkCount}`
      )
      const overview = await mainApp.cdp.evaluate(
        `window.api.getBackupStorageOverview({ destinationId: ${JSON.stringify(dest.id)} })`
      )
      if (destinationKind === 'local_fs') {
        incrementalPhysicalBytes = getTreeBytes(repoLocator.backupRepoDir)
      }
      const netGrowthBytes =
        initialPhysicalBytes !== null && incrementalPhysicalBytes !== null
          ? incrementalPhysicalBytes - initialPhysicalBytes
          : job2.transferredBytes
      report.incrementalBackup = {
        reusedChunkCount: job2.reusedChunkCount,
        writtenChunkCount: job2.writtenChunkCount,
        transferredBytes: job2.transferredBytes,
        initialStoredBytes: job1.totalStoredBytes,
        incrementalStoredBytes: job2.totalStoredBytes,
        initialPhysicalBytes,
        incrementalPhysicalBytes,
        netGrowthBytes,
        recoveryPointCount: overview?.recoveryPointCount ?? null
      }
      return `reusedChunks=${job2.reusedChunkCount}, writtenChunks=${job2.writtenChunkCount}, netGrowthBytes=${netGrowthBytes}`
    })

    // 13. Restore incremental snapshot into separate empty location
    await runStep('13_restore_incremental_snapshot', async () => {
      mkdirSync(restoreIncP, { recursive: true })
      mkdirSync(restoreIncV, { recursive: true })
      const r2 = await mainApp.cdp.evaluate(
        `window.api.restoreRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job2.snapshotId,
          targetProfileDir: restoreIncP,
          targetVaultDir: restoreIncV,
          recoverySecret
        })})`
      )
      assert(
        r2?.verifiedFileCount >= 8,
        `Unexpected incremental restore count: ${r2?.verifiedFileCount}`
      )
      return `verifiedFileCount=${r2.verifiedFileCount}`
    })

    // 14. Run hardened integrity verifier with SnapshotStage Incremental
    await runStep('14_verify_incremental_restored_integrity', async () => {
      const vr = runVerifyRestoredIntegrityPs1({
        verifierPs1,
        profileDir: restoreIncP,
        vaultDir: restoreIncV,
        manifestPath,
        sourcesRoot,
        stage: 'Incremental'
      })
      report.incrementalRestoreVerify = vr
      assert(
        vr.exitCode === 0 && vr.jsonOk === true && vr.actualSchema === EXPECTED_SCHEMA,
        `Incremental restore verify failed: ${JSON.stringify(vr)}`
      )
      return `exitCode=0, ok=true, schema=${vr.actualSchema}`
    })

    // 15. Confirm original initial snapshot remains independently restorable
    await runStep('15_recheck_initial_snapshot_independently_restorable', async () => {
      mkdirSync(restoreRecheckP, { recursive: true })
      mkdirSync(restoreRecheckV, { recursive: true })
      const r1b = await mainApp.cdp.evaluate(
        `window.api.restoreRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job1.snapshotId,
          targetProfileDir: restoreRecheckP,
          targetVaultDir: restoreRecheckV,
          recoverySecret
        })})`
      )
      assert(
        r1b?.verifiedFileCount >= 6,
        `Unexpected re-check initial restore count: ${r1b?.verifiedFileCount}`
      )
      const vr = runVerifyRestoredIntegrityPs1({
        verifierPs1,
        profileDir: restoreRecheckP,
        vaultDir: restoreRecheckV,
        manifestPath,
        sourcesRoot,
        stage: 'Initial'
      })
      report.initialRecheckRestoreVerify = vr
      assert(
        vr.exitCode === 0 && vr.jsonOk === true && vr.actualSchema === EXPECTED_SCHEMA,
        `Initial re-check verify failed: ${JSON.stringify(vr)}`
      )
      return `exitCode=0, ok=true, schema=${vr.actualSchema}`
    })

    // 16. Verify wrong recovery key rejection
    await runStep('16_verify_wrong_recovery_key_rejection', async () => {
      const chk = await mainApp.cdp.evaluate(
        `window.api.checkBackupRecoveryKey(${JSON.stringify({
          ...repoLocator,
          snapshotId: job2.snapshotId,
          recoverySecret: wrongSecret
        })})`
      )
      const rejectedCheckKey = chk?.valid === false && chk?.reasonCode === 'wrong_key'
      assert(rejectedCheckKey, `Wrong key check unexpected result: ${JSON.stringify(chk)}`)

      mkdirSync(restoreWrongP, { recursive: true })
      mkdirSync(restoreWrongV, { recursive: true })
      let rejectedRestore = false
      try {
        await mainApp.cdp.evaluate(
          `window.api.restoreRecoveryPoint(${JSON.stringify({
            ...repoLocator,
            snapshotId: job2.snapshotId,
            targetProfileDir: restoreWrongP,
            targetVaultDir: restoreWrongV,
            recoverySecret: wrongSecret
          })})`
        )
      } catch {
        rejectedRestore = true
      }
      assert(rejectedRestore, 'Expected restoreRecoveryPoint with wrong key to fail')
      const partialArtifactsPresent =
        existsSync(join(restoreWrongP, 'vault-catalog.db')) ||
        existsSync(join(restoreWrongV, 'vault.json'))
      assert(!partialArtifactsPresent, 'Wrong-key restore left partial artifacts behind')
      report.wrongKeyCheck = { rejectedCheckKey, rejectedRestore, partialArtifactsPresent }
      return 'checkBackupRecoveryKey=wrong_key, restore rejected, 0 partial artifacts'
    })

    // 17. Verify controlled interruption and recovery
    await runStep('17_verify_controlled_interruption_and_recovery', async () => {
      const cancelOutcome = await mainApp.cdp.evaluate(`(async () => {
        const j = await window.api.startBackup({ destinationId: ${JSON.stringify(dest.id)}, recoverySecret: ${JSON.stringify(recoverySecret)} });
        const ack = await window.api.cancelBackup(j.id);
        return { jobId: j.id, ack };
      })()`)
      const cancelledJob = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getBackupJob(${JSON.stringify(cancelOutcome.jobId)})`,
        'cancelled backup'
      )
      assert(
        cancelledJob.status === 'cancelled',
        `Expected cancelled status for controlled interruption, got ${cancelledJob.status}`
      )
      const priorVerify = await mainApp.cdp.evaluate(
        `window.api.verifyRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job2.snapshotId,
          recoverySecret
        })})`
      )
      const priorSnapshotStillValid = priorVerify?.schemaVersion === EXPECTED_SCHEMA
      assert(
        priorSnapshotStillValid,
        'Prior snapshot failed verification after controlled cancellation'
      )

      const start3 = await mainApp.cdp.evaluate(
        `window.api.startBackup({ destinationId: ${JSON.stringify(dest.id)}, recoverySecret: ${JSON.stringify(recoverySecret)} })`
      )
      const job3 = await waitForJob(
        mainApp.cdp.evaluate,
        `window.api.getBackupJob(${JSON.stringify(start3.id)})`,
        'recovery backup',
        240000
      )
      const recoveryBackupCompleted = job3.status === 'completed'
      assert(recoveryBackupCompleted, `Recovery backup failed: ${job3.errorMessage || job3.status}`)
      const recVerify = await mainApp.cdp.evaluate(
        `window.api.verifyRecoveryPoint(${JSON.stringify({
          ...repoLocator,
          snapshotId: job3.snapshotId,
          recoverySecret
        })})`
      )
      const recoverySnapshotVerified = recVerify?.schemaVersion === EXPECTED_SCHEMA
      assert(recoverySnapshotVerified, 'Recovery snapshot verification failed')
      report.interruptionRecovery = {
        interruptedStatus: cancelledJob.status,
        priorSnapshotStillValid,
        recoveryBackupCompleted,
        recoverySnapshotVerified
      }
      return `cancelled=${cancelledJob.status}, priorValid=true, recoverySnapshot=${job3.snapshotId}`
    })

    // Close main instance gracefully before launching restored library UI check
    await closeGracefully(mainApp.proc, mainApp.cdp)
    mainApp = null
    await sleep(400)

    // 18. Confirm restored photos, video, and documents are accessible in packaged app
    await runStep('18_confirm_restored_media_accessible', async () => {
      restoreApp = await launchElectron(exePath, kitRoot, restoreIncP, env)
      const photosPage = await restoreApp.cdp.evaluate(
        `window.api.getPhotosPage({ limit: 50, offset: 0 })`
      )
      const photoNames = ['synth_sunrise.jpg', 'synth_forest.png', 'synth_ocean_incremental.jpg']
      let photosReady = 0
      for (const name of photoNames) {
        const item = (photosPage.items || []).find((p) => p.fileName === name)
        assert(item, `Missing restored photo: ${name}`)
        const thumb = await restoreApp.cdp.evaluate(
          `window.api.getThumbnail({ locationId: ${item.id}, expectedByteSize: ${item.byteSize}, expectedMtimeMs: ${item.filesystemMtimeMs ?? 'null'} })`
        )
        const orig = await restoreApp.cdp.evaluate(
          `window.api.getOriginalPhoto({ locationId: ${item.id} })`
        )
        assert(thumb?.status === 'ready', `Restored thumbnail failed for ${name}: ${thumb?.status}`)
        assert(
          orig?.status === 'ready',
          `Restored original photo failed for ${name}: ${orig?.status}`
        )
        photosReady += 1
      }

      const clipItem = (photosPage.items || []).find((p) => p.fileName === 'synth_clip.mp4')
      assert(clipItem, 'Missing restored video synth_clip.mp4')
      const vidInt = await restoreApp.cdp.evaluate(`window.api.checkVideoIntegrity(${clipItem.id})`)
      assert(vidInt?.playbackSupported === true, `Video not playable: ${JSON.stringify(vidInt)}`)
      const vidPb = await restoreApp.cdp.evaluate(
        `window.api.prepareVideoPlayback({ locationId: ${clipItem.id} })`
      )
      assert(
        vidPb?.status === 'ready' && vidPb?.streamUrl,
        `prepareVideoPlayback failed: ${JSON.stringify(vidPb)}`
      )
      const vidDom = await restoreApp.cdp.evaluate(`(async () => {
        const v = document.createElement('video');
        v.muted = true;
        v.preload = 'metadata';
        v.src = ${JSON.stringify(vidPb.streamUrl)};
        await new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('video metadata timeout')), 15000);
          v.onloadedmetadata = () => { clearTimeout(t); res(true); };
          v.onerror = () => { clearTimeout(t); rej(new Error('video error ' + (v.error?.code || 'unknown'))); };
        });
        return { readyState: v.readyState, duration: v.duration };
      })()`)
      assert(
        vidDom.readyState >= 1 && vidDom.duration > 1,
        `Invalid video playback metadata: ${JSON.stringify(vidDom)}`
      )

      await restoreApp.cdp.evaluate(`window.api.startDocumentExtraction({ scope: 'all' })`)
      await waitForJob(
        restoreApp.cdp.evaluate,
        `window.api.getDocumentExtractionProgress()`,
        'restored document extraction'
      )
      const docsPage = await restoreApp.cdp.evaluate(
        `window.api.getDocumentsPage({ limit: 50, offset: 0 })`
      )
      const expectedDocs = [
        'synth_receipt.pdf',
        'synth_notes.docx',
        'synth_unicode_café_notes.txt',
        'synth_incremental_note.txt'
      ]
      let documentsExtracted = 0
      for (const name of expectedDocs) {
        const d = (docsPage.items || []).find((x) => x.fileName === name)
        assert(d, `Missing restored document: ${name}`)
        const p = await restoreApp.cdp.evaluate(
          `window.api.getDocumentPreview({ fileLocationId: ${d.fileLocationId} })`
        )
        assert(
          p?.preview?.extractionStatus === 'extracted' &&
            p?.preview?.previewStatus === 'ready' &&
            typeof p?.preview?.extractedText === 'string' &&
            p.preview.extractedText.trim().length > 0,
          `Document preview failed for ${name}: ${JSON.stringify(p?.preview?.extractionStatus)}`
        )
        documentsExtracted += 1
      }

      const rendererErrors =
        restoreApp.cdp.runtimeErrors.length + restoreApp.cdp.consoleErrors.length
      assert(
        rendererErrors === 0,
        `Restored app reported ${rendererErrors} renderer/console errors`
      )
      report.restoredMediaAccess = {
        photosReady,
        videoPlayable: true,
        videoDurationSec: Number(vidDom.duration.toFixed(2)),
        documentsExtracted,
        rendererErrors
      }
      return `photosReady=3/3, videoDuration=${vidDom.duration.toFixed(2)}s, docsExtracted=4/4, errors=0`
    })

    await closeGracefully(restoreApp.proc, restoreApp.cdp)
    restoreApp = null
    await sleep(400)

    // 19. Verify original synthetic files remain unchanged
    await runStep('19_verify_original_synthetic_files_unchanged', async () => {
      const inv = verifySourcesUnchanged(sourcesRoot, manifest, baselineSources)
      report.sourceInvariance = inv
      assert(inv.mismatches === 0, `${inv.mismatches} synthetic source file(s) changed`)
      return `${inv.totalVerified}/${inv.totalVerified} synthetic fixtures bitwise unchanged`
    })

    // 20. Confirm restored catalog has no unresolved integrity errors across all 3 restored sets
    await runStep('20_confirm_restored_catalog_no_integrity_errors', async () => {
      const cInit = runVerifyRestoredIntegrityPs1({
        verifierPs1,
        profileDir: restoreInitP,
        vaultDir: restoreInitV,
        manifestPath,
        sourcesRoot,
        stage: 'Initial'
      })
      const cInc = runVerifyRestoredIntegrityPs1({
        verifierPs1,
        profileDir: restoreIncP,
        vaultDir: restoreIncV,
        manifestPath,
        sourcesRoot,
        stage: 'Incremental'
      })
      const cRecheck = runVerifyRestoredIntegrityPs1({
        verifierPs1,
        profileDir: restoreRecheckP,
        vaultDir: restoreRecheckV,
        manifestPath,
        sourcesRoot,
        stage: 'Initial'
      })
      report.finalCatalogIntegrityVerify = cInc
      for (const [label, res] of [
        ['restore-initial', cInit],
        ['restore-incremental', cInc],
        ['restore-initial-recheck', cRecheck]
      ]) {
        assert(
          res.exitCode === 0 &&
            res.jsonOk === true &&
            res.actualSchema === EXPECTED_SCHEMA &&
            res.integrity === 'ok' &&
            res.foreignKeyViolations === 0 &&
            res.errorCount === 0,
          `Final integrity check failed for ${label}: ${JSON.stringify(res)}`
        )
      }
      return 'All 3 restored catalogs report integrity=ok, foreignKeyViolations=0, schema=35, errors=0'
    })
  } catch (err) {
    report.fatalError = String(err?.message || err)
  } finally {
    await closeGracefully(mainApp?.proc, mainApp?.cdp)
    await closeGracefully(restoreApp?.proc, restoreApp?.cdp)
  }

  const evaluation = evaluateLiveAcceptanceReport(report, {
    expectedSchema: EXPECTED_SCHEMA,
    requireLiveTarget
  })
  report.ok = evaluation.ok
  report.qualifiesForLiveAcceptance = evaluation.qualifiesForLiveAcceptance
  report.evaluation = evaluation

  const serialized = JSON.stringify(report, null, 2)
  assertNoSecretsInReportText(serialized, forbiddenSecrets)
  writeFileSync(reportPath, serialized, 'utf8')
  console.log(
    JSON.stringify({
      ok: report.ok,
      qualifiesForLiveAcceptance: report.qualifiesForLiveAcceptance,
      storageClassification: report.storageClassification,
      destinationKind,
      passedSteps: report.steps.filter((s) => s.status === 'PASS').length,
      totalSteps: 20,
      failedSteps: evaluation.failedSteps,
      reasons: evaluation.reasons,
      reportPath
    })
  )
  process.exit(report.ok === true ? 0 : 1)
}

main().catch((err) => {
  console.error('[FATAL] run-live-backup-acceptance:', err?.message || err)
  process.exit(1)
})
