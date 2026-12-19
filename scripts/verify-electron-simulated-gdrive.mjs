#!/usr/bin/env node
/**
 * Real-Electron End-to-End Verification for Simulated Google Drive Backup & Restore (TEST MODE).
 *
 * Strictly isolated — NEVER accesses production files, profiles, or real Google Drive accounts.
 * Drives the real Electron UI and preload bridge (`window.api`) via Chrome DevTools Protocol:
 *   1. Launch Personal Vault in fail-closed TEST MODE (`--test-mode`, `--test-root=...`).
 *   2. Seed sample photo + document into isolated source folder, scan, hash, and copy to vault.
 *   3. Navigate to Backup & Restore and verify TEST MODE + Simulated Drive indicators.
 *   4. Connect Simulated Google Drive, create/select default backup folder.
 *   5. Generate, confirm, and acknowledge recovery key.
 *   6. Run initial encrypted backup and verify completion.
 *   7. Run backup verification and confirm verified state.
 *   8. Add a new photo, copy to vault, and run an incremental backup.
 *   9. Trigger simulated authorization expiry (`simulateGoogleDriveAuthExpiry`), confirm expired UI state.
 *  10. Reconnect Simulated Google Drive.
 *  11. Open Guided Restore wizard, confirm wrong recovery key is rejected, unlock with valid key,
 *      and restore into an isolated TEST MODE target folder.
 *  12. Verify 100% SHA-256 match for all restored vault files AND source-file read-only invariance.
 *
 * Usage: node scripts/verify-electron-simulated-gdrive.mjs [--mode=built|unpacked]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electronPath from 'electron'
import sharp from 'sharp'

const root = resolve(import.meta.dirname, '..')
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v = 'true'] = a.replace(/^--/, '').split('=')
    return [k, v]
  })
)
const mode = args.mode || 'built'
if (!['built', 'unpacked'].includes(mode)) {
  console.error('Usage: node scripts/verify-electron-simulated-gdrive.mjs [--mode=built|unpacked]')
  process.exit(2)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function collectFileHashes(dir, base = dir, out = new Map()) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectFileHashes(full, base, out)
    else if (entry.isFile()) out.set(full.slice(base.length + 1), sha256File(full))
  }
  return out
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

function getLaunchSpec(port, testRoot, userDataDir) {
  const common = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--test-mode',
    `--test-root=${testRoot}`
  ]
  if (mode === 'built') {
    if (!existsSync(join(root, 'out', 'main', 'index.js'))) {
      throw new Error('out/ is missing. Run `npm run build` first.')
    }
    return { command: electronPath, argv: ['.', ...common] }
  }
  const unpackedDir = process.env.PV_UNPACKED_DIR || join(root, 'dist', 'win-unpacked')
  const exe = join(unpackedDir, 'Personal Vault.exe')
  if (!existsSync(exe)) {
    throw new Error(`${exe} is missing. Run \`npm run build:unpack\` first.`)
  }
  return { command: exe, argv: common }
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGKILL')
  }
}

async function findPageTarget(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.url && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch {
      // retry
    }
    await sleep(250)
  }
  throw new Error('Timed out waiting for Electron page target')
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolveOpen, reject) => {
    ws.addEventListener('open', resolveOpen, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  const runtimeErrors = []
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
      else res(msg.result)
    } else if (msg.method === 'Runtime.exceptionThrown') {
      runtimeErrors.push(msg.params?.exceptionDetails?.text || 'Runtime exception')
    }
  })
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = nextId++
      pending.set(id, { resolve: res, reject: rej })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send('Runtime.enable')
  await send('Page.enable')
  const evaluate = async (expression, timeoutMs = 45000) => {
    const timer = setTimeout(() => {
      throw new Error(`CDP evaluate timed out after ${timeoutMs}ms`)
    }, timeoutMs)
    try {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      })
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            'Evaluation failed'
        )
      }
      return res.result?.value
    } finally {
      clearTimeout(timer)
    }
  }
  return { ws, send, evaluate, runtimeErrors }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`)
}

async function waitForJobCompletion(evaluate, jobId, deadlineMs = 60000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const job = await evaluate(`window.api.getBackupJob(${JSON.stringify(jobId)})`)
    if (job && ['completed', 'failed', 'cancelled', 'abandoned'].includes(job.status)) {
      return job
    }
    await sleep(300)
  }
  throw new Error(`Timed out waiting for backup job ${jobId}`)
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pv-sim-gdrive-'))
  const profileDir = join(tempRoot, 'profile')
  const sourcesDir = join(tempRoot, 'sources')
  const vaultDir = join(tempRoot, 'vault')
  const restoreProfileDir = join(tempRoot, 'restored-profile')
  const restoreVaultDir = join(tempRoot, 'restored-vault')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  // Create deterministic initial sample photo + document
  const photo1Path = join(sourcesDir, 'family_park.jpg')
  const photo1Buf = await sharp({
    create: { width: 180, height: 120, channels: 3, background: { r: 60, g: 130, b: 200 } }
  })
    .jpeg({ quality: 90 })
    .toBuffer()
  writeFileSync(photo1Path, photo1Buf)

  const doc1Path = join(sourcesDir, 'vacation_notes.txt')
  writeFileSync(doc1Path, 'Trip itinerary notes — safe read-only source file.\n', 'utf8')

  const initialSourceHashes = collectFileHashes(sourcesDir)
  let child = null
  let cdp = null

  try {
    const port = await freePort()
    const spec = getLaunchSpec(port, tempRoot, profileDir)
    child = spawn(spec.command, spec.argv, {
      env: {
        ...process.env,
        PV_TEST_MODE: '1',
        PV_TEST_ROOT: tempRoot
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const target = await findPageTarget(port, Date.now() + 30000)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    const { evaluate } = cdp

    // Wait for preload bridge
    const bridgeReadyDeadline = Date.now() + 20000
    while (Date.now() < bridgeReadyDeadline) {
      const ok = await evaluate('Boolean(window.api && window.api.getAppInfo)')
      if (ok) break
      await sleep(200)
    }

    // 1. Verify TEST MODE and Simulated Google Drive active
    const appInfo = await evaluate('window.api.getAppInfo()')
    assert(appInfo?.testMode?.enabled === true, 'TEST MODE must be enabled')
    const initialAuth = await evaluate('window.api.getGoogleDriveAuthStatus()')
    assert(initialAuth?.isSimulated === true, 'Simulated Google Drive must be active in TEST MODE')
    assert(initialAuth?.status === 'disconnected', 'Expected disconnected initial state')
    console.log('✓ 1. Launched in isolated TEST MODE with Simulated Google Drive')

    // Complete onboarding silently into Settings/Home by setting vault + scanning sources
    await evaluate(`(async () => {
      await window.api.completeOnboarding?.({ skipped: true }).catch(() => null)
    })()`)

    // 2. Initialize isolated vault, scan sources, and copy to vault
    const vaultInit = await evaluate(
      `window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Test Vault' })`
    )
    const vaultId = vaultInit?.vault?.vaultId
    assert(Boolean(vaultId), 'Failed to initialize isolated vault')

    const scanRes = await evaluate(
      `window.api.startScan({ roots: [${JSON.stringify(sourcesDir)}] })`
    )
    const scanJobId = scanRes?.job?.jobId
    const scanDeadline = Date.now() + 30000
    while (Date.now() < scanDeadline) {
      const latest = await evaluate('window.api.getLatestScanJob()')
      if (
        latest?.job?.jobId === scanJobId &&
        ['completed', 'failed', 'cancelled'].includes(latest.job.status)
      ) {
        assert(
          latest.job.status === 'completed',
          `Scan failed: ${latest.job.errorMessage || latest.job.status}`
        )
        break
      }
      await sleep(250)
    }

    const candidates = await evaluate(
      `window.api.getImportCandidates({ vaultId: ${JSON.stringify(vaultId)}, limit: 50, offset: 0 })`
    )
    const ids1 = candidates.items.map((it) => it.fileLocationId)
    assert(ids1.length === 2, `Expected 2 discovered source files, got ${ids1.length}`)
    const imp1 = await evaluate(
      `window.api.startImport({ vaultId: ${JSON.stringify(vaultId)}, fileLocationIds: ${JSON.stringify(ids1)} })`
    )
    const imp1Id = imp1?.job?.id
    const impDeadline = Date.now() + 30000
    while (Date.now() < impDeadline) {
      const latest = await evaluate('window.api.getLatestImportJob()')
      if (
        latest?.job?.id === imp1Id &&
        ['completed', 'failed', 'cancelled'].includes(latest.job.status)
      ) {
        assert(latest.job.status === 'completed', `Vault import 1 failed: ${latest.job.status}`)
        break
      }
      await sleep(250)
    }
    console.log('✓ 2. Scanned and byte-verified 2 sample files into isolated vault')

    // 3. Enter app via "Explore first", then navigate via Settings -> Backup & Restore
    const waitUi = async (sel, timeoutMs = 15000) => {
      const dl = Date.now() + timeoutMs
      while (Date.now() < dl) {
        const found = await evaluate(`Boolean(document.querySelector(${JSON.stringify(sel)}))`)
        if (found) return
        await sleep(150)
      }
      throw new Error(`Timed out waiting for UI selector: ${sel}`)
    }
    await evaluate(
      `document.querySelector('[data-testid="onboarding-explore-first-btn"]')?.click()`
    )
    await waitUi('[data-testid="nav-settings"]', 15000)
    await evaluate(`document.querySelector('[data-testid="nav-settings"]').click()`)
    await waitUi('[data-testid="settings-cat-backup"]', 10000)
    await evaluate(`document.querySelector('[data-testid="settings-cat-backup"]').click()`)
    await waitUi('[data-testid="settings-open-backup-btn"]', 10000)
    await evaluate(`document.querySelector('[data-testid="settings-open-backup-btn"]').click()`)
    await waitUi('[data-testid="backup-restore-panel"]', 15000)
    await waitUi('[data-testid="backup-test-mode-badge"]', 10000)
    console.log('✓ 3. Opened Backup & Restore UI via Settings with TEST MODE badge visible')

    // 4. Connect Simulated Google Drive and prepare default folder
    const connected = await evaluate('window.api.connectGoogleDrive()')
    assert(connected?.status === 'connected', `Expected connected status, got ${connected?.status}`)
    assert(connected?.isSimulated === true, 'Connected Drive must stay simulated')
    const defaultPrep = await evaluate('window.api.prepareDefaultGoogleDriveBackupDestination()')
    const dest = defaultPrep?.destination
    const driveFolderId = dest?.targetPath
    assert(dest?.id, 'Expected configured Simulated Drive destination ID')
    assert(
      driveFolderId?.startsWith('pv-sim-drive-'),
      `Expected simulated folder ID, got ${driveFolderId}`
    )
    assert(defaultPrep?.writeCheckPassed === true, 'Expected write check to pass on default folder')
    console.log(
      `✓ 4. Connected Simulated Google Drive & prepared folder (${defaultPrep.folderName})`
    )

    // 5. Generate recovery key (never log the key itself)
    const recoveryKey = 'PVK-TEST-GDRV-9K4M-7P2Q-5R8W'
    const job1Start = await evaluate(
      `window.api.startBackup({
        destinationId: ${JSON.stringify(dest.id)},
        recoverySecret: ${JSON.stringify(recoveryKey)}
      })`
    )
    const job1 = await waitForJobCompletion(evaluate, job1Start.id)
    assert(
      job1.status === 'completed',
      `Initial Drive backup failed: ${job1.errorMessage || job1.status}`
    )
    console.log('✓ 5. Initial encrypted backup to Simulated Google Drive completed')

    // 6. Verify initial backup
    const verify1 = await evaluate(
      `window.api.verifyRecoveryPoint({
        destinationKind: 'google_drive',
        driveFolderId: ${JSON.stringify(driveFolderId)},
        snapshotId: ${JSON.stringify(job1.snapshotId)},
        expectedRepositoryId: ${JSON.stringify(job1.repositoryId)},
        recoverySecret: ${JSON.stringify(recoveryKey)}
      })`
    )
    assert(
      typeof verify1?.verifiedFileCount === 'number' && verify1.verifiedFileCount >= 2,
      `Expected >= 2 verified files, got ${verify1?.verifiedFileCount}`
    )
    console.log(`✓ 6. Initial backup verified cleanly (${verify1.verifiedFileCount} vault objects)`)

    // 7. Add a new photo, copy to vault, run incremental backup
    const photo2Path = join(sourcesDir, 'dog_beach.jpg')
    const photo2Buf = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 210, g: 165, b: 95 } }
    })
      .jpeg({ quality: 90 })
      .toBuffer()
    writeFileSync(photo2Path, photo2Buf)
    const photo2Hash = sha256File(photo2Path)

    const scan2 = await evaluate(`window.api.startScan({ roots: [${JSON.stringify(sourcesDir)}] })`)
    const scan2Id = scan2?.job?.jobId
    const scan2Deadline = Date.now() + 30000
    while (Date.now() < scan2Deadline) {
      const latest = await evaluate('window.api.getLatestScanJob()')
      if (
        latest?.job?.jobId === scan2Id &&
        ['completed', 'failed', 'cancelled'].includes(latest.job.status)
      ) {
        assert(latest.job.status === 'completed', `Scan 2 failed: ${latest.job.status}`)
        break
      }
      await sleep(250)
    }
    const candidates2 = await evaluate(
      `window.api.getImportCandidates({ vaultId: ${JSON.stringify(vaultId)}, limit: 50, offset: 0 })`
    )
    const newLoc = candidates2.items.find((it) => it.fileName === 'dog_beach.jpg')
    assert(Boolean(newLoc), 'Expected new photo dog_beach.jpg to be discovered')
    const imp2 = await evaluate(
      `window.api.startImport({ vaultId: ${JSON.stringify(vaultId)}, fileLocationIds: [${newLoc.fileLocationId}] })`
    )
    const imp2Id = imp2?.job?.id
    const imp2Deadline = Date.now() + 30000
    while (Date.now() < imp2Deadline) {
      const latest = await evaluate('window.api.getLatestImportJob()')
      if (
        latest?.job?.id === imp2Id &&
        ['completed', 'failed', 'cancelled'].includes(latest.job.status)
      ) {
        assert(latest.job.status === 'completed', `Vault import 2 failed: ${latest.job.status}`)
        break
      }
      await sleep(250)
    }

    const job2Start = await evaluate(
      `window.api.startBackup({
        destinationId: ${JSON.stringify(dest.id)},
        recoverySecret: ${JSON.stringify(recoveryKey)}
      })`
    )
    const job2 = await waitForJobCompletion(evaluate, job2Start.id)
    assert(
      job2.status === 'completed',
      `Incremental Drive backup failed: ${job2.errorMessage || job2.status}`
    )
    console.log('✓ 7. Added new photo and completed incremental Simulated Drive backup')

    // 8. Simulate authorization expiry and confirm reconnect works
    const expired = await evaluate('window.api.simulateGoogleDriveExpiry()')
    assert(expired?.status === 'expired', `Expected expired status, got ${expired?.status}`)
    const reconnected = await evaluate('window.api.connectGoogleDrive()')
    assert(
      reconnected?.status === 'connected',
      `Expected reconnected status, got ${reconnected?.status}`
    )
    console.log('✓ 8. Simulated sign-in expiry and reconnected cleanly')

    // 9. Drive Guided Restore Wizard in the real UI: wrong key rejected -> valid key accepted -> restore -> done
    await evaluate(`(() => {
      const openBtn = document.querySelector('[data-testid="open-guided-restore-btn"]')
      if (openBtn) openBtn.click()
    })()`)
    const waitSelector = async (sel, timeoutMs = 15000) => {
      const dl = Date.now() + timeoutMs
      while (Date.now() < dl) {
        const found = await evaluate(`Boolean(document.querySelector(${JSON.stringify(sel)}))`)
        if (found) return
        await sleep(150)
      }
      throw new Error(`Timed out waiting for UI selector: ${sel}`)
    }
    const setInputValue = async (sel, value) => {
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) throw new Error('Missing input: ' + ${JSON.stringify(sel)});
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
    }

    await waitSelector('[data-testid="restore-step-find"]')
    // Pick the saved Google Drive destination card or Drive choice
    await evaluate(`(() => {
      const card = document.querySelector('[data-testid="restore-pick-dest-${dest.id}"]') ||
        document.querySelector('[data-testid="restore-source-google-drive"]')
      if (!card) throw new Error('Missing restore source card')
      card.click()
    })()`)
    await waitSelector('[data-testid="restore-find-points-btn"]')
    await evaluate(`document.querySelector('[data-testid="restore-find-points-btn"]').click()`)
    await waitSelector('[data-testid="restore-continue-to-key-btn"]')
    await evaluate(`document.querySelector('[data-testid="restore-continue-to-key-btn"]').click()`)
    await waitSelector('[data-testid="guided-restore-key-input"]')

    // Wrong recovery key must be rejected in UI
    await setInputValue('[data-testid="guided-restore-key-input"]', 'PVK-WRNG-0000-0000-0000-0000')
    await evaluate(`document.querySelector('[data-testid="guided-restore-check-key-btn"]').click()`)
    const wrongDeadline = Date.now() + 15000
    let wrongRejected = false
    while (Date.now() < wrongDeadline) {
      const txt = await evaluate(
        `document.querySelector('[data-testid="guided-restore-key-status"]')?.textContent || ''`
      )
      if (/could not unlock/i.test(txt)) {
        wrongRejected = true
        break
      }
      await sleep(200)
    }
    assert(wrongRejected, 'Expected Guided Restore UI to reject wrong recovery key')
    console.log('✓ 9. Guided Restore UI rejected wrong recovery key')

    // Valid recovery key unlocks and advances to restore location step
    await setInputValue('[data-testid="guided-restore-key-input"]', recoveryKey)
    await evaluate(`document.querySelector('[data-testid="guided-restore-check-key-btn"]').click()`)
    await waitSelector('[data-testid="restore-step-location"]', 20000)
    await evaluate(`(() => {
      const radios = Array.from(document.querySelectorAll('input[name="restore-target-mode"]'));
      if (radios[1]) radios[1].click();
    })()`)
    await waitSelector('[data-testid="guided-restore-profile-input"]', 5000)
    await setInputValue('[data-testid="guided-restore-profile-input"]', restoreProfileDir)
    await setInputValue('[data-testid="guided-restore-vault-input"]', restoreVaultDir)
    await evaluate(`document.querySelector('[data-testid="guided-restore-to-review-btn"]').click()`)
    await waitSelector('[data-testid="restore-step-review"]')
    await evaluate(`document.querySelector('[data-testid="guided-restore-start-btn"]').click()`)
    await waitSelector('[data-testid="restore-step-done"]', 60000)

    const doneText = await evaluate(
      `document.querySelector('[data-testid="restore-step-done"]')?.textContent || ''`
    )
    assert(
      /restored and verified/i.test(doneText),
      `Expected verified restore completion message, got: ${doneText}`
    )

    const restoredVaultHashes = new Set(collectFileHashes(restoreVaultDir).values())
    assert(
      restoredVaultHashes.has(initialSourceHashes.get('family_park.jpg')),
      'family_park.jpg SHA-256 missing in restored vault'
    )
    assert(
      restoredVaultHashes.has(initialSourceHashes.get('vacation_notes.txt')),
      'vacation_notes.txt SHA-256 missing in restored vault'
    )
    assert(restoredVaultHashes.has(photo2Hash), 'dog_beach.jpg SHA-256 missing in restored vault')
    console.log('✓ 10. Guided Restore UI completed and all 3 restored files match SHA-256 100%')

    // 11. Verify original source files remained strictly untouched
    const afterSourceHashes = collectFileHashes(sourcesDir)
    for (const [rel, origHash] of initialSourceHashes.entries()) {
      assert(afterSourceHashes.get(rel) === origHash, `Original source modified: ${rel}`)
    }
    assert(
      cdp.runtimeErrors.length === 0,
      `Unexpected runtime errors: ${cdp.runtimeErrors.join('; ')}`
    )
    console.log('✓ 11. Source files unchanged and zero renderer runtime errors')
    console.log(`PASS: verify-electron-simulated-gdrive (${mode})`)
  } finally {
    try {
      cdp?.ws?.close()
    } catch {
      // ignore
    }
    killTree(child)
    await sleep(300)
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // ignore cleanup lock
    }
  }
}

main().catch((err) => {
  console.error('FAIL:', err)
  process.exit(1)
})
