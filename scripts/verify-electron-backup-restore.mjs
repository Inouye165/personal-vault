/**
 * Real-Electron end-to-end verification for Stage 8B Sub-slice 1C:
 * - Launches the built or unpacked Personal Vault executable against an isolated profile.
 * - Verifies the Backup & Restore UI tab and "files outside the vault are excluded" notice.
 * - Imports fixture files into an isolated vault, sets photo rating/flag & collection.
 * - Runs a full backup, exercises pause + Electron restart + resume to completion.
 * - Verifies the recovery point and restores into a separate isolated profile + vault.
 * - Launches Electron against the restored profile and verifies restored hashes & annotations.
 * - Verifies Electron refuses startup on an incomplete restored profile (.pv-restore-in-progress.json).
 *
 * Usage: node scripts/verify-electron-backup-restore.mjs [--mode=built|unpacked]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import electronPath from 'electron'

const root = resolve(import.meta.dirname, '..')
const MAX_BUFFER_CHARS = 8192
const MAX_DIAG_CHARS = 4000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseMode(argv = process.argv.slice(2)) {
  const args = Object.fromEntries(
    argv.map((a) => {
      const [k, v = 'true'] = a.replace(/^--/, '').split('=')
      return [k, v]
    })
  )
  const mode = args.mode || 'built'
  if (!['built', 'unpacked'].includes(mode)) {
    throw new Error(
      'Usage: node scripts/verify-electron-backup-restore.mjs [--mode=built|unpacked]'
    )
  }
  return mode
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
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

function getLaunchSpec(port, userDataDir, mode = 'built') {
  const common = [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`]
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
  if (!child?.pid || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore already-exited child
    }
  }
}

export function formatExitCode(code, signal) {
  const parts = []
  if (typeof code === 'number') {
    const hex = (code >>> 0).toString(16).toUpperCase().padStart(8, '0')
    parts.push(`${code} (0x${hex})`)
  }
  if (signal) {
    parts.push(`signal=${signal}`)
  }
  return parts.length > 0 ? parts.join(', ') : 'unknown'
}

export function sanitizeDiagnostics(text) {
  if (!text) return ''
  let out = String(text)
  out = out.replace(/PV-RECOVERY-[A-Za-z0-9-]+/gi, '[REDACTED_RECOVERY_KEY]')
  out = out.replace(/\bPV-[A-Z0-9]{4}(?:-[A-Z0-9]{4})+\b/g, '[REDACTED_RECOVERY_KEY]')
  out = out.replace(
    /[A-Za-z0-9._-]+\.apps\.googleusercontent\.com/gi,
    '[REDACTED_GOOGLE_CLIENT_ID]'
  )
  out = out.replace(/GOCSPX-[A-Za-z0-9_-]+/g, '[REDACTED_GOOGLE_SECRET]')
  out = out.replace(/\bAIza[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_GOOGLE_API_KEY]')
  out = out.replace(/\bya29\.[A-Za-z0-9_.-]+\b/g, '[REDACTED_OAUTH_TOKEN]')
  out = out.replace(/\b1\/\/[A-Za-z0-9_.-]+\b/g, '[REDACTED_OAUTH_TOKEN]')
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b/g,
    '[REDACTED_TOKEN]'
  )
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED_TOKEN]')
  out = out.replace(
    /((?:PV_GOOGLE_CLIENT_ID|PV_GOOGLE_CLIENT_SECRET|client_id|client_secret|access_token|refresh_token|id_token|recoveryKey|recovery_key|recovery_passphrase)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
    '$1[REDACTED]'
  )
  if (out.length > MAX_DIAG_CHARS) {
    out = `... (truncated)\n${out.slice(-MAX_DIAG_CHARS)}`
  }
  return out
}

function appendBounded(current, chunk) {
  const combined = current + chunk.toString('utf8')
  return combined.length > MAX_BUFFER_CHARS ? combined.slice(-MAX_BUFFER_CHARS) : combined
}

function collectDiagnostics(userDataDir, stdoutBuf, stderrBuf) {
  const parts = []
  const startupLogPath = join(userDataDir, 'startup.log')
  if (existsSync(startupLogPath)) {
    try {
      const lines = readFileSync(startupLogPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(-15)
        .join('\n')
      parts.push(`startup.log (tail):\n${sanitizeDiagnostics(lines) || '(empty)'}`)
    } catch (err) {
      parts.push(`startup.log: (unreadable: ${err instanceof Error ? err.message : String(err)})`)
    }
  } else {
    parts.push('startup.log: (not created)')
  }

  const cleanStderr = sanitizeDiagnostics(stderrBuf.trim())
  if (cleanStderr) {
    parts.push(`stderr:\n${cleanStderr}`)
  }
  const cleanStdout = sanitizeDiagnostics(stdoutBuf.trim())
  if (cleanStdout) {
    parts.push(`stdout:\n${cleanStdout}`)
  }
  return parts.join('\n')
}

async function findPageTarget(port, deadline, options = {}) {
  const { signal, pollIntervalMs = 150 } = options
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new Error('Aborted waiting for Electron CDP page target')
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal })
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.url && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch {
      /* not ready yet or aborted */
    }
    if (signal?.aborted) {
      throw new Error('Aborted waiting for Electron CDP page target')
    }
    await sleep(pollIntervalMs)
  }
  throw new Error('Timed out waiting for Electron CDP page target')
}

function connectCdp(wsUrl) {
  return new Promise((resolveConn, reject) => {
    const ws = new WebSocket(wsUrl)
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('open', () => resolveConn(client))
    ws.addEventListener('error', (err) => reject(err))
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) rej(new Error(msg.error.message))
        else res(msg.result)
      }
    })
    const client = {
      send(method, params = {}) {
        const id = nextId++
        return new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej })
          ws.send(JSON.stringify({ id, method, params }))
        })
      },
      async eval(expression) {
        const res = await this.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true
        })
        if (res.exceptionDetails) {
          throw new Error(
            res.exceptionDetails.exception?.description ||
              res.exceptionDetails.text ||
              'Renderer eval exception'
          )
        }
        return res.result?.value
      },
      close() {
        ws.close()
      }
    }
  })
}

export async function launchAndConnect(userDataDir, options = {}) {
  const {
    mode = 'built',
    stage = 'launch',
    cdpTimeoutMs = 25_000,
    uiReadyTimeoutMs = 20_000,
    spawnFn = spawn,
    freePortFn = freePort,
    findTargetFn = findPageTarget,
    connectCdpFn = connectCdp,
    killTreeFn = killTree,
    command: commandOverride,
    argv: argvOverride,
    cwd = root,
    env: envOverride,
    onChildSpawned
  } = options

  const port = await freePortFn()
  const spec = commandOverride
    ? { command: commandOverride, argv: argvOverride ?? [] }
    : getLaunchSpec(port, userDataDir, mode)
  const { command, argv } = spec
  const env = { ...(envOverride ?? process.env) }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawnFn(command, argv, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  onChildSpawned?.(child)

  let stdoutBuf = ''
  let stderrBuf = ''
  const onStdout = (chunk) => {
    stdoutBuf = appendBounded(stdoutBuf, chunk)
  }
  const onStderr = (chunk) => {
    stderrBuf = appendBounded(stderrBuf, chunk)
  }
  child.stdout?.on('data', onStdout)
  child.stderr?.on('data', onStderr)

  let substage = 'waiting for CDP target'
  let spawnError = null
  let exitInfo = null
  const abortController = new AbortController()

  const formatSpawnFailure = (err) => {
    const errCode = err && typeof err === 'object' && 'code' in err ? err.code : 'error'
    const msg = sanitizeDiagnostics(err instanceof Error ? err.message : String(err))
    const diags = collectDiagnostics(userDataDir, stdoutBuf, stderrBuf)
    return new Error(
      `[${stage}] Failed to launch Electron during ${substage} (${errCode}): ${msg}\nCommand: ${command}\n${diags}`
    )
  }

  const formatEarlyExit = (code, signal) => {
    const breakpointHint =
      typeof code === 'number' && code >>> 0 === 0x80000003
        ? '\nNote: Windows STATUS_BREAKPOINT (0x80000003) occurred before the window became ready.'
        : ''
    const diags = collectDiagnostics(userDataDir, stdoutBuf, stderrBuf)
    return new Error(
      `[${stage}] Electron exited early during ${substage} (exit=${formatExitCode(code, signal)}).${breakpointHint}\n${diags}`
    )
  }

  let onChildError
  let onChildExit
  const processTerminatedPromise = new Promise((_, reject) => {
    onChildError = (err) => {
      spawnError = err
      abortController.abort()
      reject(formatSpawnFailure(err))
    }
    onChildExit = (code, signal) => {
      exitInfo = { code, signal }
      abortController.abort()
      reject(formatEarlyExit(code, signal))
    }
    child.once('error', onChildError)
    child.once('exit', onChildExit)
  })
  // Prevent unhandled rejection crashes when another branch resolves or rejects first.
  processTerminatedPromise.catch(() => {})

  const detachLaunchListeners = () => {
    if (onChildError) child.removeListener('error', onChildError)
    if (onChildExit) child.removeListener('exit', onChildExit)
    child.stdout?.removeListener('data', onStdout)
    child.stderr?.removeListener('data', onStderr)
  }

  let cdp = null
  try {
    substage = 'waiting for CDP target'
    let page
    try {
      page = await Promise.race([
        findTargetFn(port, Date.now() + cdpTimeoutMs, { signal: abortController.signal }),
        processTerminatedPromise
      ])
    } catch (err) {
      if (spawnError) throw formatSpawnFailure(spawnError)
      if (exitInfo) throw formatEarlyExit(exitInfo.code, exitInfo.signal)
      if (child.exitCode !== null || child.signalCode !== null) {
        throw formatEarlyExit(child.exitCode, child.signalCode)
      }
      const diags = collectDiagnostics(userDataDir, stdoutBuf, stderrBuf)
      const detail = sanitizeDiagnostics(err instanceof Error ? err.message : String(err))
      throw new Error(
        `[${stage}] Timed out after ${cdpTimeoutMs}ms waiting for Electron window/CDP target on 127.0.0.1:${port} while process stayed running (pid=${child.pid ?? 'unknown'}): ${detail}\n${diags}`,
        { cause: err }
      )
    }

    substage = 'connecting to CDP'
    cdp = await Promise.race([connectCdpFn(page.webSocketDebuggerUrl), processTerminatedPromise])
    await Promise.race([cdp.send('Runtime.enable'), processTerminatedPromise])

    substage = 'waiting for renderer UI'
    const readyDeadline = Date.now() + uiReadyTimeoutMs
    let uiReady = false
    while (Date.now() < readyDeadline) {
      if (spawnError) throw formatSpawnFailure(spawnError)
      if (exitInfo) throw formatEarlyExit(exitInfo.code, exitInfo.signal)
      const ok = await Promise.race([
        cdp.eval(`Boolean(window.api && document.querySelector('#main-sidebar'))`),
        processTerminatedPromise
      ])
      if (ok) {
        uiReady = true
        break
      }
      await sleep(150)
    }

    if (!uiReady) {
      if (spawnError) throw formatSpawnFailure(spawnError)
      if (exitInfo) throw formatEarlyExit(exitInfo.code, exitInfo.signal)
      if (child.exitCode !== null || child.signalCode !== null) {
        throw formatEarlyExit(child.exitCode, child.signalCode)
      }
      const diags = collectDiagnostics(userDataDir, stdoutBuf, stderrBuf)
      throw new Error(
        `[${stage}] Timed out after ${uiReadyTimeoutMs}ms waiting for renderer UI (window.api and #main-sidebar) while process stayed running (pid=${child.pid ?? 'unknown'}).\n${diags}`
      )
    }

    detachLaunchListeners()
    return { child, cdp, command }
  } catch (err) {
    detachLaunchListeners()
    try {
      cdp?.close()
    } catch {
      // Ignore CDP close errors during cleanup
    }
    if (child.exitCode === null) {
      killTreeFn(child)
    }
    throw err
  }
}

// Create a minimal valid 1x1 PNG
function createMinimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex'
  )
}

async function main() {
  const mode = parseMode()
  const workRoot = mkdtempSync(join(tmpdir(), 'pv-8b-1c-e2e-'))
  const sourceDir = join(workRoot, 'sources')
  const vaultDir = join(workRoot, 'vault')
  const profileDir = join(workRoot, 'profile')
  const backupRepoDir = join(workRoot, 'backup-usb')
  const restoreProfileDir = join(workRoot, 'restored-profile')
  const restoreVaultDir = join(workRoot, 'restored-vault')
  const incompleteProfileDir = join(workRoot, 'incomplete-profile')

  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(backupRepoDir, { recursive: true })
  mkdirSync(incompleteProfileDir, { recursive: true })

  const photoPath = join(sourceDir, 'family-photo.png')
  writeFileSync(photoPath, createMinimalPng())
  // Add a 12 MiB file so multi-chunk backup has room to pause/resume cleanly across restart
  const largeDocPath = join(sourceDir, 'archive-doc.txt')
  const largeBuf = Buffer.alloc(12 * 1024 * 1024, 0x41)
  largeBuf.write('Personal Vault Stage 8B 1C Verification Document\n', 0, 'utf8')
  writeFileSync(largeDocPath, largeBuf)

  const origPhotoSha = sha256File(photoPath)
  const origDocSha = sha256File(largeDocPath)
  const origPhotoStat = statSync(photoPath)
  const origDocStat = statSync(largeDocPath)

  const trackedChildren = new Set()
  const openSessions = new Set()
  const trackChild = (child) => trackedChildren.add(child)
  const closeSession = async (session) => {
    openSessions.delete(session)
    try {
      session.cdp.close()
    } catch {
      // Ignore close error
    }
    killTree(session.child)
    trackedChildren.delete(session.child)
    await sleep(400)
  }

  const cleanupSignalHandler = (sig) => {
    for (const child of trackedChildren) {
      killTree(child)
    }
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  process.once('SIGINT', cleanupSignalHandler)
  process.once('SIGTERM', cleanupSignalHandler)

  try {
    // 1. Launch app with isolated profile, import files, annotate, verify UI, start & pause backup
    console.log(`[1/5] Launching ${mode} Electron against isolated profile...`)
    const session1 = await launchAndConnect(profileDir, {
      mode,
      stage: '[1/5] initial launch',
      onChildSpawned: trackChild
    })
    openSessions.add(session1)

    // Verify Backup & Restore tab and exclusion notice in UI
    const uiCheck = await session1.cdp.eval(`(async () => {
      const buttons = Array.from(document.querySelectorAll('#main-sidebar button'));
      const backupBtn = buttons.find((b) => /Backup & Restore/i.test(b.textContent || ''));
      if (!backupBtn) throw new Error('Backup & Restore nav button not found');
      backupBtn.click();
      await new Promise((r) => setTimeout(r, 200));
      const text = document.body.innerText;
      if (!/Choose (where to save your backup|a backup location)/i.test(text)) {
        throw new Error('Missing guided Step 1 heading on Backup & Restore screen');
      }
      const page = await window.api.listBackupJobs({ limit: 20, offset: 0 });
      if (page.total !== 0 || page.limit !== 20 || page.offset !== 0) {
        throw new Error('Unexpected initial backup history: ' + JSON.stringify(page));
      }
      const alert = document.querySelector('.backup-restore-panel [role="alert"]');
      if (alert) throw new Error('Backup screen failed to load: ' + alert.textContent);
      return true;
    })()`)
    if (!uiCheck) throw new Error('UI check failed')

    // Initialize vault & import source files via IPC bridge, set annotation & collection
    console.log('[2/5] Initializing vault, importing files, setting annotations...')
    const { importJobId, vaultId } = await session1.cdp.eval(`(async () => {
      const vaultInit = await window.api.initializeVault({
        vaultPath: ${JSON.stringify(vaultDir)},
        vaultName: 'E2E Test Vault'
      });
      const vaultId = vaultInit.vault?.vaultId;
      if (!vaultId) throw new Error('Failed to initialize vault');
      const scan = await window.api.startScan({ roots: [${JSON.stringify(sourceDir)}] });
      const scanDeadline = Date.now() + 20000;
      while (Date.now() < scanDeadline) {
        const latest = await window.api.getLatestScanJob();
        if (latest && latest.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const candidates = await window.api.getImportCandidates({ vaultId, limit: 20, offset: 0 });
      const ids = candidates.items.map((i) => i.fileLocationId);
      if (ids.length < 2) throw new Error('Expected 2 import candidates, got ' + ids.length);
      const imp = await window.api.startImport({ vaultId, fileLocationIds: ids });
      const impDeadline = Date.now() + 20000;
      while (Date.now() < impDeadline) {
        const latest = await window.api.getLatestImportJob();
        if (latest && latest.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const photos = await window.api.getPhotosPage({ limit: 10, offset: 0 });
      const photo = photos.items[0];
      if (!photo) throw new Error('Expected imported photo in photos page');
      const expectedRevision =
        'rev:' +
        photo.discoveryObservationId +
        ':' +
        photo.byteSize +
        ':' +
        (photo.filesystemMtimeMs ?? 'null') +
        ':' +
        (photo.activeHash ?? 'null');
      await window.api.setPhotoAnnotation({
        fileLocationId: photo.id,
        expectedRevision,
        expectedVersion: photo.annotationVersion ?? 0,
        rating: 5,
        flag: 'pick'
      });
      const col = await window.api.createCollection({ name: 'E2E Backup Collection' });
      await window.api.addCollectionMember({
        collectionId: col.collection.id,
        fileLocationId: photo.id,
        expectedRevision
      });
      return { importJobId: imp.job?.id ?? imp.importId ?? 'completed', vaultId };
    })()`)
    console.log(`   Imported into vault ${vaultId} (job ${importJobId})`)

    // Configure destination (with 1 MiB/s rate cap so pause catches mid-transfer deterministically)
    console.log('[3/5] Starting backup, pausing mid-transfer, restarting Electron, and resuming...')
    const pausedJobId = await session1.cdp.eval(`(async () => {
      const dest = await window.api.configureBackupDestination({
        name: 'E2E USB Drive',
        kind: 'local_fs',
        targetPath: ${JSON.stringify(backupRepoDir)},
        maxBytesPerSecond: 1048576
      });
      const job = await window.api.startBackup({ destinationId: dest.id });
      await new Promise((r) => setTimeout(r, 600));
      await window.api.pauseBackup(job.id);
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const current = await window.api.getBackupJob(job.id);
        if (current && (current.status === 'paused' || current.status === 'completed')) {
          return current.id;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return job.id;
    })()`)

    await closeSession(session1)

    // 2. Relaunch Electron against the same profileDir, resume paused/interrupted job, verify, and restore
    const session2 = await launchAndConnect(profileDir, {
      mode,
      stage: '[3/5] restart launch',
      onChildSpawned: trackChild
    })
    openSessions.add(session2)

    const verifySummary = await session2.cdp.eval(`(async () => {
      const jobBefore = await window.api.getBackupJob(${JSON.stringify(pausedJobId)});
      if (!jobBefore) throw new Error('Paused/interrupted job not found after restart');
      let completedSnapshotId = jobBefore.snapshotId;
      if (jobBefore.status === 'paused' || jobBefore.status === 'interrupted') {
        const resumed = await window.api.resumeBackup(jobBefore.id);
        completedSnapshotId = resumed.snapshotId;
      }
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        const current = await window.api.getBackupJob(jobBefore.id);
        if (current && current.status === 'completed') {
          completedSnapshotId = current.snapshotId;
          break;
        }
        if (current && current.status === 'failed') {
          throw new Error('Resumed backup failed: ' + current.errorMessage);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const backupBtn = Array.from(document.querySelectorAll('#main-sidebar button'))
        .find((button) => /Backup & Restore/i.test(button.textContent || ''));
      if (!backupBtn) throw new Error('Backup & Restore nav button not found on restart');
      backupBtn.click();
      const unverifiedDeadline = Date.now() + 5000;
      let sawUnverifiedPrompt = false;
      while (Date.now() < unverifiedDeadline) {
        const alert = document.querySelector('.backup-restore-panel [role="alert"]');
        if (alert) throw new Error('Backup screen failed to load: ' + alert.textContent);
        const histBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          /View backup history/i.test(b.textContent || '')
        );
        if (histBtn) {
          throw new Error('Unverified backup entered View backup history before verification check');
        }
        if (/Backup saved, not checked yet/i.test(document.body.innerText)) {
          sawUnverifiedPrompt = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!sawUnverifiedPrompt) {
        throw new Error('Expected saved-but-unverified prompt before verification');
      }
      const rps = await window.api.listRecoveryPoints({ backupRepoDir: ${JSON.stringify(backupRepoDir)} });
      const completeRp = rps.recoveryPoints.find((r) => r.snapshotId === completedSnapshotId);
      if (!completeRp || !completeRp.isComplete) {
        throw new Error('Recovery point not marked complete after resume');
      }
      const verified = await window.api.verifyRecoveryPoint({
        backupRepoDir: ${JSON.stringify(backupRepoDir)},
        snapshotId: completedSnapshotId
      });
      if (typeof verified.verifiedAtMs !== 'number') {
        throw new Error('Expected verifiedAtMs timestamp from verifyRecoveryPoint');
      }
      const destsAfterVerify = await window.api.listBackupDestinations({ enabledOnly: true });
      const verifiedDest = destsAfterVerify.find((d) => d.id === jobBefore.destinationId);
      if (
        !verifiedDest ||
        verifiedDest.lastVerifiedSnapshotId !== completedSnapshotId ||
        verifiedDest.lastVerifiedAtMs !== verified.verifiedAtMs ||
        verifiedDest.verifiedSnapshots?.[completedSnapshotId] !== verified.verifiedAtMs
      ) {
        throw new Error('Persisted destination verification record mismatch after verifyRecoveryPoint');
      }
      return { completedSnapshotId, jobId: jobBefore.id, verified };
    })()`)

    await closeSession(session2)

    // Reopen Electron after verification to confirm verified backup persists in Backup History across restarts
    const session2b = await launchAndConnect(profileDir, {
      mode,
      stage: '[3/5] post-verify reopen',
      onChildSpawned: trackChild
    })
    openSessions.add(session2b)

    const restored = await session2b.cdp.eval(`(async () => {
      const backupBtn = Array.from(document.querySelectorAll('#main-sidebar button'))
        .find((button) => /Backup & Restore/i.test(button.textContent || ''));
      if (!backupBtn) throw new Error('Backup & Restore nav button not found on post-verify restart');
      backupBtn.click();
      const readyDeadline = Date.now() + 5000;
      let expandedHistory = false;
      while (Date.now() < readyDeadline) {
        const alert = document.querySelector('.backup-restore-panel [role="alert"]');
        if (alert) throw new Error('Backup screen failed to load: ' + alert.textContent);
        if (!expandedHistory) {
          const histBtn = Array.from(document.querySelectorAll('button')).find((b) =>
            /View backup history/i.test(b.textContent || '')
          );
          if (histBtn) {
            histBtn.click();
            expandedHistory = true;
          }
        }
        const matchedStatus = document.querySelector('[data-testid="backup-job-status-' + ${JSON.stringify(pausedJobId)} + '"]');
        if (matchedStatus?.textContent === 'completed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const jobStatus = document.querySelector('[data-testid="backup-job-status-' + ${JSON.stringify(pausedJobId)} + '"]');
      if (jobStatus?.textContent !== 'completed') {
        throw new Error('Verified job missing from Backup History after restart');
      }
      const bodyText = document.body.innerText;
      if (!/Checked on /i.test(bodyText)) {
        throw new Error('Expected Checked on verification timestamp after restart');
      }
      return await window.api.restoreRecoveryPoint({
        backupRepoDir: ${JSON.stringify(backupRepoDir)},
        snapshotId: ${JSON.stringify(verifySummary.completedSnapshotId)},
        targetProfileDir: ${JSON.stringify(restoreProfileDir)},
        targetVaultDir: ${JSON.stringify(restoreVaultDir)}
      });
    })()`)
    console.log(
      `   Verified & restored snapshot ${verifySummary.completedSnapshotId} (${restored.verifiedFileCount} files)`
    )

    await closeSession(session2b)

    // 3. Verify restored file hashes & untouched originals
    console.log('[4/5] Verifying restored file hashes and launching restored profile...')
    const restoredPhotoPath = join(
      restoreVaultDir,
      'files',
      origPhotoSha.slice(0, 2),
      origPhotoSha,
      'family-photo.png'
    )
    const restoredDocPath = join(
      restoreVaultDir,
      'files',
      origDocSha.slice(0, 2),
      origDocSha,
      'archive-doc.txt'
    )
    if (sha256File(restoredPhotoPath) !== origPhotoSha) {
      throw new Error('Restored photo SHA-256 mismatch')
    }
    if (sha256File(restoredDocPath) !== origDocSha) {
      throw new Error('Restored document SHA-256 mismatch')
    }
    if (
      sha256File(photoPath) !== origPhotoSha ||
      statSync(photoPath).mtimeMs !== origPhotoStat.mtimeMs ||
      sha256File(largeDocPath) !== origDocSha ||
      statSync(largeDocPath).mtimeMs !== origDocStat.mtimeMs
    ) {
      throw new Error('Original source files were modified!')
    }

    // Launch Electron against restoreProfileDir and verify restored vault & annotations
    const session3 = await launchAndConnect(restoreProfileDir, {
      mode,
      stage: '[4/5] restored profile launch',
      onChildSpawned: trackChild
    })
    openSessions.add(session3)
    const restoredUiCheck = await session3.cdp.eval(`(async () => {
      const activeVault = await window.api.getActiveVault();
      if (!activeVault?.vault || activeVault.vault.vaultPath !== ${JSON.stringify(restoreVaultDir)}) {
        throw new Error('Restored active vault path mismatch: ' + JSON.stringify(activeVault));
      }
      const photos = await window.api.getPhotosPage({ limit: 10, offset: 0 });
      const photo = photos.items[0];
      if (!photo || photo.rating !== 5 || photo.flag !== 'pick') {
        throw new Error('Restored photo annotation mismatch: ' + JSON.stringify(photo));
      }
      const cols = await window.api.listCollections();
      if (!cols.items.some((c) => c.name === 'E2E Backup Collection')) {
        throw new Error('Restored collection missing');
      }
      return { vaultPath: activeVault.vault.vaultPath, rating: photo.rating, flag: photo.flag };
    })()`)
    console.log(`   Restored profile verified in Electron: ${JSON.stringify(restoredUiCheck)}`)
    await closeSession(session3)

    // 4. Verify rejection of incomplete restored profile
    console.log('[5/5] Verifying startup rejection of incomplete restored profile...')
    writeFileSync(
      join(incompleteProfileDir, '.pv-restore-in-progress.json'),
      JSON.stringify({
        formatVersion: 1,
        restoreJobId: '00000000-0000-4000-8000-000000000001',
        repositoryId: '00000000-0000-4000-8000-000000000002',
        snapshotId: 'incomplete-snap',
        targetProfileDir: incompleteProfileDir,
        targetVaultDir: null,
        startedAtMs: Date.now()
      }),
      'utf8'
    )

    const port4 = await freePort()
    const spec4 = getLaunchSpec(port4, incompleteProfileDir, mode)
    const env4 = { ...process.env, PV_DISABLE_ERROR_DIALOG: '1' }
    delete env4.ELECTRON_RUN_AS_NODE
    const res4 = spawnSync(spec4.command, spec4.argv, {
      cwd: root,
      env: env4,
      timeout: 15_000,
      encoding: 'utf8'
    })
    if (res4.error) {
      throw new Error(
        `[5/5] incomplete profile launch failed (${res4.error.code ?? 'error'}): ${sanitizeDiagnostics(res4.error.message)}`
      )
    }
    if (res4.status === 0) {
      throw new Error(
        'Expected Electron to refuse startup on incomplete restored profile, but it exited 0'
      )
    }
    if (existsSync(join(incompleteProfileDir, 'annotations', 'review-journal.jsonl'))) {
      throw new Error('Incomplete profile startup created review-journal.jsonl!')
    }
    const startupLog = existsSync(join(incompleteProfileDir, 'startup.log'))
      ? sanitizeDiagnostics(readFileSync(join(incompleteProfileDir, 'startup.log'), 'utf8'))
      : ''
    if (!/RestoreIncompleteError|Refusing startup/i.test(startupLog)) {
      throw new Error(
        `Expected RestoreIncompleteError in startup.log (exit=${formatExitCode(res4.status, res4.signal)}), got:\n${startupLog}`
      )
    }
    console.log(
      `   Incomplete profile cleanly rejected (exit=${formatExitCode(res4.status, res4.signal)}).`
    )
    console.log(`ALL CHECKS PASSED (mode=${mode}, executable=${spec4.command}).`)
  } finally {
    process.removeListener('SIGINT', cleanupSignalHandler)
    process.removeListener('SIGTERM', cleanupSignalHandler)
    for (const session of openSessions) {
      try {
        session.cdp.close()
      } catch {
        // Ignore close error
      }
    }
    for (const child of trackedChildren) {
      killTree(child)
    }
    trackedChildren.clear()
    await sleep(300)
    try {
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Best-effort cleanup on Windows
    }
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isEntrypoint) {
  main().catch((err) => {
    const raw = err instanceof Error ? err.stack || err.message : String(err)
    console.error(sanitizeDiagnostics(raw))
    process.exit(1)
  })
}
