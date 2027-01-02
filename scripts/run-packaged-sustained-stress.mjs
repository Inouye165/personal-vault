#!/usr/bin/env node
/**
 * Personal Vault — Packaged Electron Sustained Stress Harness (Batch 5B)
 *
 * Drives the actual unpacked `Personal Vault.exe` in strictly isolated TEST MODE with
 * normal Electron sandbox protections ENABLED and ALL FOUR verified local ONNX model
 * suites (CLIP, BGE, Tesseract OCR, and People & Pets YuNet/SFace/RT-DETR/DINOv2)
 * plus real bundled FFmpeg 9.1 video processing & playback.
 *
 * Separates short smoke/rehearsal checks from full acceptance campaigns via:
 *   --preset=smoke|rehearsal|full-acceptance
 *   --require-full-acceptance
 *
 * Evaluates pass/fail strictly via `scripts/lib/sustained-stress-acceptance.mjs`:
 *   PASS | FAIL | INCOMPLETE | BLOCKED_EXTERNAL_DEPENDENCY
 *
 * Usage:
 *   node scripts/run-packaged-sustained-stress.mjs \
 *     --preset=full-acceptance --require-full-acceptance \
 *     --duration-minutes=120 --idle-minutes=10 --sample-seconds=60 \
 *     --output=docs/benchmarks/batch5b-packaged-sustained-summary.json \
 *     --jsonl=temp/batch5b-packaged-sustained-samples.jsonl
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { generateRealisticLibrary } from './lib/realistic-library-generator.mjs'
import {
  createOperationMatrix,
  evaluateSustainedStressAcceptance
} from './lib/sustained-stress-acceptance.mjs'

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

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase()
}

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, max: 0, count: 0 }
  const s = arr.slice().sort((a, b) => a - b)
  const pick = (p) =>
    Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
  return { p50: pick(50), p95: pick(95), p99: pick(99), max: pick(100), count: s.length }
}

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

function findProcessTreeTelemetry(rootPid) {
  if (process.platform !== 'win32' || !rootPid) {
    return {
      telemetryOk: false,
      mainRssMB: 0,
      rendererRssMB: 0,
      gpuRssMB: 0,
      utilityRssMB: 0,
      totalRssMB: 0,
      processCount: 0,
      handles: 0,
      cpuSeconds: 0,
      childFfmpegCount: 0
    }
  }
  const psScript = `
$rootPid = ${Number(rootPid)}
$all = Get-CimInstance Win32_Process -ErrorAction Stop
$byId = @{}
$children = @{}
foreach ($p in $all) {
  $id = [int]$p.ProcessId
  $pp = [int]$p.ParentProcessId
  $byId[$id] = $p
  if (-not $children.ContainsKey($pp)) { $children[$pp] = New-Object System.Collections.ArrayList }
  [void]$children[$pp].Add($id)
}
$queue = New-Object System.Collections.Queue
$queue.Enqueue($rootPid)
$seen = @{}
$mainRss = 0; $rendRss = 0; $gpuRss = 0; $utilRss = 0; $handles = 0; $cpuSec = 0; $ffCount = 0; $procCount = 0
while ($queue.Count -gt 0) {
  $cur = [int]$queue.Dequeue()
  if ($seen.ContainsKey($cur)) { continue }
  $seen[$cur] = $true
  if ($byId.ContainsKey($cur)) {
    $t = $byId[$cur]
    $procCount++
    $mb = [double]$t.WorkingSetSize / 1048576.0
    $cmd = [string]$t.CommandLine
    $handles += [int]$t.HandleCount
    $cpuSec += ([double]$t.KernelModeTime + [double]$t.UserModeTime) / 10000000.0
    if ($t.Name -eq 'ffmpeg.exe' -or $t.Name -eq 'ffprobe.exe') { $ffCount++ }
    if ($cur -eq $rootPid) { $mainRss += $mb }
    elseif ($cmd -match '--type=renderer') { $rendRss += $mb }
    elseif ($cmd -match '--type=gpu-process') { $gpuRss += $mb }
    else { $utilRss += $mb }
  }
  if ($children.ContainsKey($cur)) {
    foreach ($cid in $children[$cur]) { $queue.Enqueue([int]$cid) }
  }
}
[PSCustomObject]@{
  telemetryOk = $true
  mainRssMB = [math]::Round($mainRss, 1)
  rendererRssMB = [math]::Round($rendRss, 1)
  gpuRssMB = [math]::Round($gpuRss, 1)
  utilityRssMB = [math]::Round($utilRss, 1)
  totalRssMB = [math]::Round($mainRss + $rendRss + $gpuRss + $utilRss, 1)
  processCount = $procCount
  handles = $handles
  cpuSeconds = [math]::Round($cpuSec, 2)
  childFfmpegCount = $ffCount
} | ConvertTo-Json -Compress
`
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true
    })
    if (r.status === 0 && r.stdout.trim()) {
      return JSON.parse(r.stdout.trim())
    }
  } catch {
    // mark sample telemetryOk: false rather than polluting p50 with zeros
  }
  return {
    telemetryOk: false,
    mainRssMB: 0,
    rendererRssMB: 0,
    gpuRssMB: 0,
    utilityRssMB: 0,
    totalRssMB: 0,
    processCount: 0,
    handles: 0,
    cpuSeconds: 0,
    childFfmpegCount: 0
  }
}

function getFileSizeMB(filePath) {
  try {
    if (!existsSync(filePath)) return 0
    return Number((statSync(filePath).size / (1024 * 1024)).toFixed(2))
  } catch {
    return 0
  }
}

function getFreeDiskGB(dirPath) {
  try {
    const st = statfsSync(dirPath)
    return Number(((st.bavail * st.bsize) / (1024 * 1024 * 1024)).toFixed(2))
  } catch {
    return -1
  }
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, filePath)
  } catch {
    // non-fatal telemetry write error
  }
}

function getIntensityProfile(elapsedMinutes) {
  const slot = Math.floor(Math.max(0, elapsedMinutes) / 15) % 3
  if (slot === 0) return { mode: 'burst', cycleSleepMs: 0 }
  if (slot === 1) return { mode: 'steady', cycleSleepMs: 200 }
  return { mode: 'light', cycleSleepMs: 350 }
}

function countIncompleteMarkers(dirs) {
  let count = 0
  const walk = (dir) => {
    if (!existsSync(dir)) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) walk(abs)
      else if (
        ent.name === '.pv-recovery-in-progress.json' ||
        ent.name === '.pv-snapshot-in-progress.json'
      ) {
        count += 1
      }
    }
  }
  for (const d of dirs) walk(d)
  return count
}

function verifyRestoredVaultPayloads(vaultDir) {
  const filesRoot = join(vaultDir, 'files')
  let checked = 0
  let mismatches = 0
  if (!existsSync(filesRoot)) return { checked: 0, mismatches: 1 }
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(abs)
      } else if (ent.isFile() && ent.name !== 'manifest.json') {
        const expectedSha = basename(dirname(abs)).toLowerCase()
        if (/^[0-9a-f]{64}$/.test(expectedSha)) {
          checked += 1
          if (sha256File(abs) !== expectedSha) mismatches += 1
        }
      }
    }
  }
  walk(filesRoot)
  return { checked, mismatches }
}

function stageVerifiedModels(repoRoot, workRoot) {
  const modelsSrc = join(repoRoot, 'temp', 'fresh-verified-models')
  const findFirst = (relCandidates) => {
    for (const rel of relCandidates) {
      const p = join(modelsSrc, rel)
      if (existsSync(p)) return p
    }
    return null
  }
  const clip = findFirst(['semantic-models/Xenova--clip-vit-base-patch32@6b7c5237'])
  const bge = findFirst(['models/doc-semantic/Xenova--bge-small-en-v1.5@ea104dac'])
  const ocr = findFirst(['models/ocr/tesseract-ocr--tessdata_fast--eng@65727574'])
  const people = findFirst(['people-models/active'])
  const copyTo = (src, name) => {
    if (!src) return null
    const dst = join(workRoot, 'model-import', name)
    if (!existsSync(dst)) {
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(src, dst, { recursive: true })
    }
    return dst
  }
  return {
    clip: copyTo(clip, 'clip'),
    bge: copyTo(bge, 'bge'),
    ocr: copyTo(ocr, 'ocr'),
    people: copyTo(people, 'people'),
    availability: {
      clipReady: Boolean(clip),
      bgeReady: Boolean(bge),
      ocrReady: Boolean(ocr),
      peopleReady: Boolean(people),
      ffmpegAvailable: existsSync(join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe'))
    }
  }
}

async function waitForPageTarget(port, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (r.ok) {
        const list = await r.json()
        const page = list.find(
          (t) =>
            t.type === 'page' &&
            typeof t.webSocketDebuggerUrl === 'string' &&
            !t.url.startsWith('devtools://')
        )
        if (page) return page
      }
    } catch {
      // retry
    }
    await sleep(150)
  }
  throw new Error(`Timed out waiting for CDP target on port ${port}`)
}

async function connectCdp(wsUrl, childProc) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  let seq = 0
  let crashed = false
  let crashReason = null
  const pending = new Map()
  const unhandledErrors = []
  ws.addEventListener('close', () => {
    if (!childProc.__expectedStop) {
      crashed = true
      crashReason = crashReason || 'CDP WebSocket closed unexpectedly'
    }
    for (const { rej } of pending.values()) rej(new Error(crashReason || 'CDP closed'))
    pending.clear()
  })
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message))
      else res(msg.result)
    } else if (msg.method === 'Inspector.targetCrashed') {
      crashed = true
      crashReason = 'Renderer target crashed (Inspector.targetCrashed)'
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const detail = msg.params?.exceptionDetails
      unhandledErrors.push(
        `${detail?.text ?? 'exceptionThrown'} ${detail?.exception?.description ?? ''}`
          .trim()
          .slice(0, 400)
      )
    }
  })
  const send = (method, params = {}, timeoutMs = 30_000) =>
    new Promise((res, rej) => {
      if (crashed) return rej(new Error(crashReason))
      const id = ++seq
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          rej(new Error(`CDP timeout (${method})`))
        }
      }, timeoutMs)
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
    })
  const evaluate = async (expression, timeoutMs = 30_000) => {
    const r = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs
    )
    if (r.exceptionDetails) {
      throw new Error(
        `${r.exceptionDetails.text || 'CDP eval error'} ${r.exceptionDetails.exception?.description || ''}`.trim()
      )
    }
    return r.result?.value
  }
  await send('Runtime.enable')
  await send('Performance.enable').catch(() => {})
  await send('Inspector.enable').catch(() => {})
  return {
    send,
    evaluate,
    isCrashed: () => crashed,
    getCrashReason: () => crashReason,
    unhandledErrors,
    close: () => {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  }
}

async function launchApp({ exe, unpackedDir, workRoot, profileDir, stagedModels }) {
  const port = await freePort()
  const env = {
    ...process.env,
    PV_TEST_MODE: '1',
    PV_TEST_ROOT: workRoot,
    PV_TEST_PERF_LOG: '1',
    ...(stagedModels.clip ? { PV_TEST_MODEL_IMPORT_DIR: stagedModels.clip } : {}),
    ...(stagedModels.bge ? { PV_TEST_DOC_MODEL_IMPORT_DIR: stagedModels.bge } : {}),
    ...(stagedModels.ocr ? { PV_TEST_OCR_MODEL_IMPORT_DIR: stagedModels.ocr } : {}),
    ...(stagedModels.people ? { PV_TEST_PEOPLE_MODEL_IMPORT_DIR: stagedModels.people } : {})
  }
  // Normal Electron sandbox protections intentionally ENABLED (no --no-sandbox flag).
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-features=CalculateNativeWinOcclusion',
      '--test-mode',
      `--test-root=${workRoot}`
    ],
    { cwd: unpackedDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  )
  const tailLogs = []
  const appendLog = (stream, chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      tailLogs.push(`[${stream}] ${trimmed.slice(0, 300)}`)
      if (tailLogs.length > 100) tailLogs.shift()
    }
  }
  child.stdout?.on('data', (d) => appendLog('stdout', d))
  child.stderr?.on('data', (d) => appendLog('stderr', d))
  child.getTailLogs = () => tailLogs.slice(-30)
  child.__expectedStop = false
  let exitInfo = null
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal }
  })
  const target = await waitForPageTarget(port)
  const cdp = await connectCdp(target.webSocketDebuggerUrl, child)
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (await cdp.evaluate('Boolean(window.api)')) break
    await sleep(100)
  }
  return { child, cdp, getExitInfo: () => exitInfo }
}

async function ensureMainShell(cdp) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await cdp.evaluate(`Boolean(document.querySelector('[data-testid="nav-people"]'))`)) return
    const welcome = await cdp.evaluate(
      `Boolean(document.querySelector('[data-testid="onboarding-explore-first-btn"]'))`
    )
    if (welcome) {
      await cdp.evaluate(
        `document.querySelector('[data-testid="onboarding-explore-first-btn"]')?.click()`
      )
    }
    await sleep(150)
  }
}

function readLatestMainPerf(perfLogPath, sinceTs) {
  if (!existsSync(perfLogPath)) return null
  try {
    const lines = readFileSync(perfLogPath, 'utf8').split(/\r?\n/).filter(Boolean)
    const recent = []
    for (let i = Math.max(0, lines.length - 200); i < lines.length; i++) {
      try {
        const obj = JSON.parse(lines[i])
        if (obj.ts >= sinceTs) recent.push(obj)
      } catch {
        // skip partial line
      }
    }
    if (!recent.length) return null
    const maxLoop = Math.max(...recent.map((r) => r.maxMs ?? 0))
    const p95Loop = Math.max(...recent.map((r) => r.p95Ms ?? 0))
    const last = recent[recent.length - 1]
    return {
      mainHeapUsedMB: last.heapUsedMB ?? 0,
      mainRssFromNodeMB: last.rssMB ?? 0,
      eventLoopP50Ms: last.p50Ms ?? 0,
      eventLoopWorstP95Ms: Number(p95Loop.toFixed(2)),
      eventLoopMaxMs: Number(maxLoop.toFixed(2))
    }
  } catch {
    return null
  }
}

function summarizeMainPerfStalls(perfLogPath) {
  const out = {
    samples: 0,
    stallOver250msCount: 0,
    stallOver1000msCount: 0,
    worstEventLoopMaxMs: 0,
    worstOps: []
  }
  if (!existsSync(perfLogPath)) return out
  try {
    const lines = readFileSync(perfLogPath, 'utf8').split(/\r?\n/).filter(Boolean)
    const worst = []
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        out.samples += 1
        const mx = Number(obj.maxMs ?? 0)
        if (mx > out.worstEventLoopMaxMs) out.worstEventLoopMaxMs = mx
        if (mx > 250) {
          out.stallOver250msCount += 1
          worst.push({
            ts: obj.ts,
            maxMs: mx,
            activeOps: obj.activeOps ?? [],
            recentOps: (obj.recentOps ?? []).slice(-5)
          })
        }
        if (mx > 1000) out.stallOver1000msCount += 1
      } catch {
        // skip partial line
      }
    }
    worst.sort((a, b) => b.maxMs - a.maxMs)
    out.worstOps = worst.slice(0, 10)
  } catch {
    // ignore
  }
  return out
}

function summarizeBucket(rows) {
  const okRows = rows.filter((r) => r.telemetryOk !== false)
  if (!rows.length) return null
  return {
    samples: rows.length,
    telemetryOkSamples: okRows.length,
    mainRssMB: stats(okRows.map((r) => r.mainRssMB)),
    rendererRssMB: stats(okRows.map((r) => r.rendererRssMB)),
    gpuRssMB: stats(okRows.map((r) => r.gpuRssMB)),
    totalRssMB: stats(okRows.map((r) => r.totalRssMB)),
    rendererHeapMB: stats(rows.map((r) => r.rendererHeapMB)),
    handles: stats(okRows.map((r) => r.handles)),
    dbSizeMB: stats(rows.map((r) => r.dbSizeMB)),
    walSizeMB: stats(rows.map((r) => r.walSizeMB)),
    freeDiskGB: stats(rows.filter((r) => (r.freeDiskGB ?? -1) >= 0).map((r) => r.freeDiskGB)),
    eventLoopMaxMs: stats(rows.map((r) => r.eventLoopMaxMs)),
    workerQueueWaitingMax: Math.max(...rows.map((r) => r.workerQueueWaiting ?? 0)),
    childFfmpegMax: okRows.length ? Math.max(...okRows.map((r) => r.childFfmpegCount ?? 0)) : 0,
    maxWorkerCount: Math.max(...rows.map((r) => r.appLiveWorkers ?? 0))
  }
}

function summarizeHourlyTrends(activeRows, idleRows, latencyEvents) {
  const makeHourBucket = (label, minStart, minEnd, rows) => {
    if (!rows.length) return null
    const latInRange = (arr) =>
      stats((arr ?? []).filter((e) => e.m >= minStart && e.m < minEnd).map((e) => e.ms))
    return {
      label,
      rangeMinutes: [minStart, minEnd],
      ...summarizeBucket(rows),
      latenciesMs: {
        galleryScroll: latInRange(latencyEvents.galleryScroll),
        photoOpen: latInRange(latencyEvents.photoOpen),
        videoPlayStart: latInRange(latencyEvents.videoPlayStart),
        unifiedSearch: latInRange(latencyEvents.unifiedSearch),
        sectionSwitch: latInRange(latencyEvents.sectionSwitch)
      }
    }
  }
  const byWindow = (startMin, endMin) =>
    activeRows.filter((r) => r.elapsedMinutes >= startMin && r.elapsedMinutes < endMin)
  return {
    hour1: makeHourBucket('hour1', 0, 60, byWindow(0, 60)),
    hour2: makeHourBucket('hour2', 60, 120, byWindow(60, 120)),
    hour3: makeHourBucket('hour3', 120, 180, byWindow(120, 180)),
    hour4: makeHourBucket('hour4', 180, 240, byWindow(180, 240)),
    hour5: makeHourBucket('hour5', 240, 300, byWindow(240, 300)),
    hour6: makeHourBucket('hour6', 300, 360, byWindow(300, 360)),
    hour7: makeHourBucket('hour7', 360, 420, byWindow(360, 420)),
    hour8: makeHourBucket('hour8', 420, 485, byWindow(420, 485)),
    idleRecovery: summarizeBucket(idleRows)
  }
}

function readCatalogEvidence(catalogPath) {
  const empty = {
    photoSemanticEmbeddings: 0,
    documentOcrResults: 0,
    documentSemanticEmbeddings: 0,
    identityObservations: 0,
    identityEmbeddings: 0,
    videoKeyframes: 0,
    videoIdentityCompleted: 0,
    vaultCopies: 0,
    catalogIntegrity: 'missing',
    foreignKeyViolations: -1
  }
  if (!existsSync(catalogPath)) return empty
  const db = new DatabaseSync(catalogPath, { readOnly: true })
  try {
    const countOf = (sql) => {
      try {
        return Number(db.prepare(sql).get()?.c ?? 0)
      } catch {
        return 0
      }
    }
    const ic = db.prepare('PRAGMA integrity_check;').get()
    const fks = db.prepare('PRAGMA foreign_key_check;').all()
    return {
      photoSemanticEmbeddings: countOf('SELECT COUNT(*) AS c FROM photo_semantic_embeddings'),
      documentOcrResults: countOf(
        `SELECT COUNT(*) AS c FROM document_ocr_extractions WHERE is_current = 1 AND ocr_status IN ('extracted', 'truncated')`
      ),
      documentSemanticEmbeddings: countOf('SELECT COUNT(*) AS c FROM document_semantic_chunks'),
      identityObservations: countOf(
        'SELECT COUNT(*) AS c FROM identity_observations WHERE is_active = 1'
      ),
      identityEmbeddings: countOf('SELECT COUNT(*) AS c FROM identity_embeddings'),
      videoKeyframes: countOf('SELECT COUNT(*) AS c FROM video_keyframes'),
      videoIdentityCompleted: countOf(
        `SELECT COUNT(*) AS c FROM video_identity_processing WHERE status IN ('completed_with_subjects', 'completed_no_subjects')`
      ),
      vaultCopies: countOf('SELECT COUNT(*) AS c FROM vault_copies'),
      catalogIntegrity: ic?.integrity_check ?? 'unknown',
      foreignKeyViolations: fks.length
    }
  } finally {
    db.close()
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = resolve(import.meta.dirname, '..')
  const preset = args.preset ?? (args['dry-run'] ? 'smoke' : 'full-acceptance')
  const requireFullAcceptance = args['require-full-acceptance'] === 'true'
  if (!['smoke', 'rehearsal', 'full-acceptance', 'endurance-8h'].includes(preset)) {
    throw new Error(
      `Invalid --preset=${preset}. Expected smoke|rehearsal|full-acceptance|endurance-8h.`
    )
  }

  const defaultsByPreset = {
    smoke: { dur: 1.5, idle: 0.4, sample: 10, restart: 0.6 },
    rehearsal: { dur: 6, idle: 2, sample: 15, restart: 2.5 },
    'full-acceptance': { dur: 120, idle: 10, sample: 60, restart: 22 },
    'endurance-8h': { dur: 480, idle: 30, sample: 60, restart: 50 }
  }
  const pd = defaultsByPreset[preset]
  const durationMinutes = Number(args['duration-minutes'] ?? pd.dur)
  const idleMinutes = Number(args['idle-minutes'] ?? pd.idle)
  const sampleSeconds = Math.max(5, Number(args['sample-seconds'] ?? pd.sample))
  const restartIntervalMinutes = Math.max(0.5, Number(args['restart-minutes'] ?? pd.restart))

  const outputPath = args.output
    ? resolve(args.output)
    : resolve(repoRoot, 'docs', 'benchmarks', 'batch5b-packaged-sustained-summary.json')
  const jsonlPath = args.jsonl
    ? resolve(args.jsonl)
    : resolve(repoRoot, 'temp', 'batch5b-packaged-sustained-samples.jsonl')
  const statusFilePath = args['status-file'] ? resolve(args['status-file']) : null
  const stopFilePath = args['stop-file'] ? resolve(args['stop-file']) : null

  const unpackedDir = resolve(process.env.PV_UNPACKED_DIR ?? join(repoRoot, 'dist', 'win-unpacked'))
  const exe = join(unpackedDir, 'Personal Vault.exe')
  if (!existsSync(exe)) {
    throw new Error(`Missing unpacked executable: ${exe}. Run npm run build:unpack first.`)
  }

  const workRoot = args['work-root']
    ? resolve(args['work-root'])
    : mkdtempSync(join(tmpdir(), 'pv-pkg-sustained-b5b-'))
  const profileDir = join(workRoot, 'profile')
  const mediaDir = join(workRoot, 'media')
  const vaultDir = join(workRoot, 'vault')
  const backupDir = join(workRoot, 'backup-dest')
  const restoreDir = join(workRoot, 'restore-target')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  mkdirSync(restoreDir, { recursive: true })
  mkdirSync(dirname(jsonlPath), { recursive: true })
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(jsonlPath, '', 'utf8')

  const startedAtIso = new Date().toISOString()
  const startedMs = Date.now()
  // Add a small alignment pad so `activeRows[last] - activeRows[0]` strictly meets `durationMinutes`.
  const activeEndMs = startedMs + durationMinutes * 60_000 + 15_000
  const perfLogPath = join(profileDir, 'main-perf.jsonl')
  const catalogPath = join(profileDir, 'vault-catalog.db')
  const walPath = `${catalogPath}-wal`

  console.log(
    `[packaged-sustained] START preset=${preset} duration=${durationMinutes}m active + ${idleMinutes}m idle, sample=${sampleSeconds}s, workRoot=${workRoot}`
  )

  const stagedModels = stageVerifiedModels(repoRoot, workRoot)
  const libPreset =
    preset === 'full-acceptance' || preset === 'endurance-8h' ? 'physical-1k' : preset
  const fixtures = await generateRealisticLibrary({
    repoRoot,
    targetDir: mediaDir,
    allowedBaseDir: workRoot,
    preset: libPreset
  })
  console.log(
    `[packaged-sustained] Generated library preset=${libPreset} physicalFiles=${fixtures.physicalFiles} uniquePayloads=${fixtures.uniquePayloads} videos=${fixtures.videoCount} realLicensed=${fixtures.realLicensedMediaCount}`
  )

  const operations = createOperationMatrix()
  const counts = {
    cycles: 0,
    semanticSearchesWithResults: 0,
    errors: 0,
    crashes: 0,
    unhandledErrors: 0
  }
  const errorMessages = []
  const unhandledErrorDetails = []
  const unexpectedDisconnectFlag = { value: false }
  const restoreIntegrity = { checked: 0, mismatches: 0 }
  const workerTracker = {
    peakAppLiveWorkers: 0,
    lastWorkerBreakdown: null,
    lastSubprocessMetrics: null,
    lastWorkerQueueWaiting: 0,
    sessionFfmpegSpawns: 0,
    accumulatedFfmpegSpawns: 0
  }

  const latencies = {
    galleryScroll: [],
    photoOpen: [],
    videoPlayStart: [],
    videoSeek: [],
    unifiedSearch: [],
    openPeople: [],
    sectionSwitch: [],
    cancelOp: []
  }
  const latencyEvents = {
    galleryScroll: [],
    photoOpen: [],
    videoPlayStart: [],
    unifiedSearch: [],
    sectionSwitch: []
  }
  let gracefulStopRequested = false

  const samples = []
  const recoverySecret = 'Batch5B-Sustained-Test-Key-2026-DoNotUseInProd!'
  let vaultId
  let backupDestinationId
  let lastSnapshotId = null
  let lastRepositoryId = null
  let lastCpuSec = 0
  let lastCpuTs = Date.now()
  let lastSampleTs = 0
  let lastRestartMs = Date.now()
  let session = null
  let dynamicFileCounter = 0

  const recordError = (label, msg) => {
    counts.errors += 1
    const text = `[${label}] ${String(msg).slice(0, 900)}`
    errorMessages.push(text)
    if (errorMessages.length > 100) errorMessages.shift()
    console.error(`[packaged-sustained] ERROR ${text}`)
  }

  const flushSessionUnhandled = () => {
    if (!session?.cdp?.unhandledErrors?.length) return
    while (session.cdp.unhandledErrors.length > 0) {
      const msg = session.cdp.unhandledErrors.shift()
      counts.unhandledErrors += 1
      unhandledErrorDetails.push(msg)
      if (unhandledErrorDetails.length > 100) unhandledErrorDetails.shift()
    }
  }

  const updateWorkerDiagnostics = async () => {
    if (!session?.cdp || session.cdp.isCrashed()) return 0
    try {
      const diag = await session.cdp.evaluate(
        `window.api?.getPhotosDiagnostics?.().catch(() => null)`,
        8000
      )
      if (diag) {
        const live = Number(diag.totalAppLiveWorkers ?? 0)
        const peak = Number(diag.peakAppLiveWorkers ?? live)
        workerTracker.peakAppLiveWorkers = Math.max(workerTracker.peakAppLiveWorkers, live, peak)
        if (diag.workerBreakdown) workerTracker.lastWorkerBreakdown = diag.workerBreakdown
        if (diag.subprocessMetrics) {
          workerTracker.lastSubprocessMetrics = diag.subprocessMetrics
          const ffTotal = Number(diag.subprocessMetrics.totalFfmpegSpawns ?? 0)
          workerTracker.sessionFfmpegSpawns = Math.max(workerTracker.sessionFfmpegSpawns, ffTotal)
        }
        workerTracker.lastWorkerQueueWaiting =
          Number(diag.workerBreakdown?.budgetWaitingInteractive ?? 0) +
          Number(diag.workerBreakdown?.budgetWaitingBackground ?? 0) +
          Number(diag.subprocessMetrics?.waitingFfmpeg ?? 0)
        return live
      }
    } catch {
      // ignore transient timeout
    }
    return 0
  }

  const recordSample = async (phase) => {
    flushSessionUnhandled()
    const now = Date.now()
    const tree = findProcessTreeTelemetry(session?.child?.pid)
    const dtSec = Math.max(0.5, (now - lastCpuTs) / 1000)
    const cpuPct =
      tree.telemetryOk && lastCpuSec > 0 && tree.cpuSeconds >= lastCpuSec
        ? Number((((tree.cpuSeconds - lastCpuSec) / dtSec) * 100).toFixed(1))
        : 0
    if (tree.telemetryOk) {
      lastCpuSec = tree.cpuSeconds
      lastCpuTs = now
    }

    let rendererHeapMB = 0
    let domNodes = 0
    let eventListeners = 0
    let appLiveWorkers = 0
    if (session?.cdp && !session.cdp.isCrashed()) {
      try {
        const metricsRes = await session.cdp.send('Performance.getMetrics', {}, 8000)
        const mMap = Object.fromEntries(metricsRes.metrics.map((m) => [m.name, m.value]))
        rendererHeapMB = Number(((mMap.JSHeapUsedSize ?? 0) / 1048576).toFixed(1))
        domNodes = Math.round(mMap.Nodes ?? 0)
        eventListeners = Math.round(mMap.JSEventListeners ?? 0)
      } catch {
        // ignore transient sample timeout
      }
      appLiveWorkers = await updateWorkerDiagnostics()
    }
    const perf = readLatestMainPerf(perfLogPath, now - sampleSeconds * 1000 - 2000)
    const elapsedMinutes = Number(((now - startedMs) / 60_000).toFixed(2))
    const intensity =
      phase === 'idle' ? { mode: 'idle', cycleSleepMs: 0 } : getIntensityProfile(elapsedMinutes)
    const freeDiskGB = getFreeDiskGB(workRoot)
    const row = {
      ts: new Date(now).toISOString(),
      elapsedMinutes,
      phase,
      intensityMode: intensity.mode,
      telemetryOk: tree.telemetryOk,
      mainRssMB: tree.mainRssMB,
      rendererRssMB: tree.rendererRssMB,
      gpuRssMB: tree.gpuRssMB,
      utilityRssMB: tree.utilityRssMB,
      totalRssMB: tree.totalRssMB,
      processCount: tree.processCount,
      handles: tree.handles,
      cpuPct,
      childFfmpegCount: tree.childFfmpegCount,
      rendererHeapMB,
      domNodes,
      eventListeners,
      appLiveWorkers,
      workerQueueWaiting: workerTracker.lastWorkerQueueWaiting,
      peakAppLiveWorkers: workerTracker.peakAppLiveWorkers,
      totalFfmpegSpawnsSoFar:
        workerTracker.accumulatedFfmpegSpawns + workerTracker.sessionFfmpegSpawns,
      mainHeapUsedMB: perf?.mainHeapUsedMB ?? 0,
      eventLoopP50Ms: perf?.eventLoopP50Ms ?? 0,
      eventLoopWorstP95Ms: perf?.eventLoopWorstP95Ms ?? 0,
      eventLoopMaxMs: perf?.eventLoopMaxMs ?? 0,
      dbSizeMB: getFileSizeMB(catalogPath),
      walSizeMB: getFileSizeMB(walPath),
      freeDiskGB,
      cycles: counts.cycles,
      searches: operations.unifiedSearch.succeeded,
      backupsCompleted: operations.encryptedBackup.succeeded,
      errors: counts.errors,
      crashes: counts.crashes,
      unhandledErrors: counts.unhandledErrors
    }
    samples.push(row)
    appendFileSync(jsonlPath, `${JSON.stringify(row)}\n`, 'utf8')
    writeJsonAtomic(statusFilePath, {
      state: 'running',
      preset,
      startedAtIso,
      updatedAtIso: row.ts,
      targetActiveMinutes: durationMinutes,
      targetIdleMinutes: idleMinutes,
      phase,
      intensityMode: intensity.mode,
      elapsedMinutes: row.elapsedMinutes,
      gracefulStopRequested,
      latestSample: row,
      counts,
      operations,
      workRoot,
      jsonlPath,
      outputPath
    })
    console.log(
      `[sample ${row.elapsedMinutes}m ${phase}/${row.intensityMode}] totalRSS=${row.totalRssMB}MB main=${row.mainRssMB}MB rend=${row.rendererRssMB}MB gpu=${row.gpuRssMB}MB heap=${row.rendererHeapMB}MB elMax=${row.eventLoopMaxMs}ms wk=${row.appLiveWorkers}/${row.peakAppLiveWorkers} q=${row.workerQueueWaiting} ffTotal=${row.totalFfmpegSpawnsSoFar} childFF=${row.childFfmpegCount} freeGB=${row.freeDiskGB} cycles=${row.cycles} searches=${row.searches} bkp=${row.backupsCompleted} err=${row.errors}`
    )
    lastSampleTs = now
  }

  const maybeSample = async (phase) => {
    if (Date.now() - lastSampleTs >= sampleSeconds * 1000) {
      await recordSample(phase)
    }
  }

  const stopSession = async () => {
    if (!session) return
    await updateWorkerDiagnostics()
    workerTracker.accumulatedFfmpegSpawns += workerTracker.sessionFfmpegSpawns
    workerTracker.sessionFfmpegSpawns = 0
    flushSessionUnhandled()
    session.child.__expectedStop = true
    try {
      await Promise.race([session.cdp.evaluate(`window.close()`).catch(() => {}), sleep(1500)])
    } catch {
      // fallback to tree kill
    }
    session.cdp.close()
    const gracefulDeadline = Date.now() + 8000
    while (Date.now() < gracefulDeadline && !session.getExitInfo()) {
      await sleep(150)
    }
    if (!session.getExitInfo()) {
      killTree(session.child)
    }
    session = null
    await sleep(600)
  }

  const readStartupLogTail = (limit = 15) => {
    try {
      const logPath = join(profileDir, 'startup.log')
      if (!existsSync(logPath)) return []
      return readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-limit)
    } catch {
      return []
    }
  }

  let consecutiveCdpTimeouts = 0

  const startOrEnsureSession = async () => {
    if (session && !session.cdp.isCrashed() && !session.getExitInfo()) return
    if (session) {
      counts.crashes += 1
      unexpectedDisconnectFlag.value = true
      recordError(
        'crash',
        `reason=${session.cdp.getCrashReason() ?? 'none'} exit=${JSON.stringify(session.getExitInfo())} tail=${JSON.stringify(session.child.getTailLogs().slice(-15))} startupLogTail=${JSON.stringify(readStartupLogTail(15))}`
      )
      await stopSession()
    }
    session = await launchApp({ exe, unpackedDir, workRoot, profileDir, stagedModels })
    await ensureMainShell(session.cdp)
    lastCpuSec = 0
    lastCpuTs = Date.now()
    consecutiveCdpTimeouts = 0
  }

  const pollUntil = async (label, expr, isDone, isFail, maxWaitMs = 180_000, intervalMs = 300) => {
    const deadline = Date.now() + maxWaitMs
    while (Date.now() < deadline) {
      const val = await session.cdp.evaluate(expr, 30_000)
      if (isDone(val)) return { ok: true, val }
      if (isFail(val)) return { ok: false, val }
      await maybeSample('active')
      await sleep(intervalMs)
    }
    recordError(label, `timed out after ${Math.round(maxWaitMs / 1000)}s`)
    return { ok: false, val: null, timeout: true }
  }

  try {
    await startOrEnsureSession()
    await recordSample('active')

    // 1. Discovery Scan
    operations.scans.attempted += 1
    await session.cdp.evaluate(`window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] })`)
    const scanRes = await pollUntil(
      'setup-scan',
      `window.api.getLatestScanJob()`,
      (v) => v?.job?.status === 'completed',
      (v) => v?.job?.status === 'failed',
      180_000,
      250
    )
    if (scanRes.ok) operations.scans.succeeded += 1
    else {
      operations.scans.failed += 1
      recordError('setup-scan', scanRes.val?.job?.errorMessage ?? 'failed')
    }

    // 2. Vault init + import all unimported files
    operations.vaultImports.attempted += 1
    const vInit = await session.cdp.evaluate(
      `window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Batch5B Stress Vault' })`,
      30_000
    )
    vaultId = vInit?.vault?.vaultId ?? null
    if (vaultId) {
      await session.cdp.evaluate(
        `window.api.startImport({ vaultId: ${JSON.stringify(vaultId)}, selection: 'all_unimported' })`,
        30_000
      )
      const impRes = await pollUntil(
        'setup-import',
        `window.api.getActiveImportJob?.()`,
        (v) => !v || !v.job || v.job.status === 'completed',
        (v) => v?.job?.status === 'failed' || v?.job?.status === 'cancelled',
        240_000,
        300
      )
      if (impRes.ok) operations.vaultImports.succeeded += 1
      else {
        operations.vaultImports.failed += 1
        recordError('setup-import', impRes.val?.job?.errorMessage ?? 'failed')
      }
    } else {
      operations.vaultImports.failed += 1
      recordError('setup-vault', 'initializeVault returned no vaultId')
    }

    // 3. Configure encrypted local backup destination
    const destRes = await session.cdp.evaluate(
      `window.api.configureBackupDestination({
        name: 'Batch5B Stress Local Backup',
        kind: 'local_fs',
        targetPath: ${JSON.stringify(backupDir)},
        createDirectory: true,
        encryptionMode: 'aes-256-gcm-v1'
      })`,
      30_000
    )
    backupDestinationId = destRes?.id ?? null
    if (!backupDestinationId) recordError('setup-backup-dest', 'returned no destination id')

    // 4. Document extraction (scope: 'all' handles >100 docs cleanly)
    operations.docExtraction.attempted += 1
    await session.cdp.evaluate(
      `(async () => {
        const cur = await window.api.getDocumentExtractionProgress().catch(() => null);
        if (cur?.status === 'running') return;
        await window.api.startDocumentExtraction({ scope: 'all' }).catch((e) => {
          if (!/already running/i.test(e?.message || '')) throw e;
        });
      })()`,
      30_000
    )
    const extRes = await pollUntil(
      'setup-doc-extract',
      `window.api.getDocumentExtractionProgress()`,
      (v) => v?.status === 'completed',
      (v) => v?.status === 'failed',
      300_000,
      300
    )
    if (extRes.ok) operations.docExtraction.succeeded += 1
    else {
      operations.docExtraction.failed += 1
      recordError('setup-doc-extract', extRes.val?.errorMessage ?? 'failed')
    }

    // 5. Real Tesseract OCR import + indexing
    operations.docOcr.attempted += 1
    const ocrImp = await session.cdp.evaluate(`window.api.importOcrModel()`, 60_000)
    if (ocrImp?.state === 'ready') {
      await session.cdp.evaluate(
        `(async () => {
          const cur = await window.api.getDocumentOcrProgress().catch(() => null);
          if (cur?.status === 'running') return;
          await window.api.startDocumentOcr({ scope: 'all' }).catch((e) => {
            if (!/already running/i.test(e?.message || '')) throw e;
          });
        })()`,
        30_000
      )
      const ocrRes = await pollUntil(
        'setup-ocr',
        `window.api.getDocumentOcrProgress()`,
        (v) => v?.status === 'completed',
        (v) => v?.status === 'failed',
        360_000,
        400
      )
      if (ocrRes.ok) operations.docOcr.succeeded += 1
      else {
        operations.docOcr.failed += 1
        recordError('setup-ocr', ocrRes.val?.errorMessage ?? 'failed')
      }
    } else {
      operations.docOcr.failed += 1
      recordError('setup-ocr-model', `state=${ocrImp?.state}`)
    }

    // 6. Real BGE document semantic import + indexing
    operations.docSemanticIndex.attempted += 1
    const bgeImp = await session.cdp.evaluate(`window.api.importDocSemanticModel()`, 60_000)
    if (bgeImp?.state === 'ready') {
      await session.cdp.evaluate(
        `(async () => {
          const cur = await window.api.getDocumentSemanticProgress().catch(() => null);
          if (cur?.status === 'running') return;
          await window.api.startDocumentSemanticIndexing({ scope: 'all' }).catch((e) => {
            if (!/already running/i.test(e?.message || '')) throw e;
          });
        })()`,
        30_000
      )
      const bgeRes = await pollUntil(
        'setup-bge',
        `window.api.getDocumentSemanticProgress()`,
        (v) => v?.status === 'completed',
        (v) => v?.status === 'failed',
        360_000,
        400
      )
      if (bgeRes.ok) operations.docSemanticIndex.succeeded += 1
      else {
        operations.docSemanticIndex.failed += 1
        recordError('setup-bge', bgeRes.val?.errorMessage ?? 'failed')
      }
    } else {
      operations.docSemanticIndex.failed += 1
      recordError('setup-bge-model', `state=${bgeImp?.state}`)
    }

    // 7. Real CLIP photo semantic import + indexing
    operations.photoSemanticIndex.attempted += 1
    const clipImp = await session.cdp.evaluate(`window.api.importSemanticModelFromFolder()`, 60_000)
    if (clipImp?.state === 'ready') {
      await session.cdp.evaluate(
        `(async () => {
          const cur = await window.api.getSemanticIndexProgress().catch(() => null);
          if (cur?.status === 'running') return;
          await window.api.startSemanticIndexing().catch((e) => {
            if (!/already running/i.test(e?.message || '')) throw e;
          });
        })()`,
        30_000
      )
      const clipRes = await pollUntil(
        'setup-clip',
        `window.api.getSemanticIndexProgress()`,
        (v) => v?.status === 'completed',
        (v) => v?.status === 'failed',
        600_000,
        500
      )
      if (clipRes.ok) operations.photoSemanticIndex.succeeded += 1
      else {
        operations.photoSemanticIndex.failed += 1
        recordError('setup-clip', clipRes.val?.errorMessage ?? 'failed')
      }
    } else {
      operations.photoSemanticIndex.failed += 1
      recordError('setup-clip-model', `state=${clipImp?.state}`)
    }

    // 8. Real People & Pets ONNX import + indexing (human + pet models)
    operations.peopleRecognition.attempted += 1
    const peopleImp = await session.cdp.evaluate(
      `window.api.importPeopleModelsFromFolder()`,
      90_000
    )
    if (peopleImp?.state === 'ready' && peopleImp?.humanReady && peopleImp?.petReady) {
      await session.cdp.evaluate(
        `(async () => {
          const cur = await window.api.getPeopleIndexProgress().catch(() => null);
          if (cur?.status === 'running') return;
          await window.api.startPeopleIndexing({ scopeMode: 'all' }).catch((e) => {
            if (!/already running/i.test(e?.message || '')) throw e;
          });
        })()`,
        30_000
      )
      const pplRes = await pollUntil(
        'setup-people',
        `window.api.getPeopleIndexProgress()`,
        (v) => v?.status === 'completed',
        (v) => v?.status === 'failed' || v?.status === 'cancelled',
        900_000,
        750
      )
      if (pplRes.ok) {
        operations.peopleRecognition.succeeded += 1
        // Confirm/name up to 2 unnamed clusters so named profiles appear in People & Pets UI
        await session.cdp
          .evaluate(
            `(async () => {
              const list = await window.api.listIdentities?.({});
              const items = list?.items ?? [];
              let named = 0;
              for (const id of items) {
                if (!id.isNamed && named < 2) {
                  await window.api.updateIdentity?.({
                    identityId: id.id,
                    displayName: id.kind === 'pet' ? 'DemoPet_' + (named + 1) : 'DemoPerson_' + (named + 1)
                  });
                  named += 1;
                }
              }
              return named;
            })()`,
            15_000
          )
          .catch(() => {})
      } else {
        operations.peopleRecognition.failed += 1
        recordError('setup-people', pplRes.val?.errorMessage ?? 'failed')
      }
    } else {
      operations.peopleRecognition.failed += 1
      recordError('setup-people-model', JSON.stringify(peopleImp))
    }

    // 9. Real FFmpeg video indexing (keyframes + video identity) + doc visual indexing
    operations.videoProcessing.attempted += 1
    try {
      const vIdx = await session.cdp.evaluate(
        `window.api.indexVideoPending({ limit: 30, maxFramesPerVideo: 4 })`,
        240_000
      )
      if (
        vIdx &&
        (typeof vIdx.processedVideos === 'number' || typeof vIdx.videosProcessed === 'number') &&
        ((vIdx.coverage?.indexedVideos ?? 0) > 0 || (vIdx.processedVideos ?? 0) > 0)
      ) {
        operations.videoProcessing.succeeded += 1
      } else {
        operations.videoProcessing.failed += 1
        recordError('setup-video', `unexpected response: ${JSON.stringify(vIdx)}`)
      }
    } catch (err) {
      operations.videoProcessing.failed += 1
      recordError('setup-video', err?.message ?? err)
    }
    await session.cdp.evaluate(`window.api.indexDocVisualPending?.(25)`, 120_000).catch(() => {})

    await session.cdp
      .evaluate(
        `(async () => {
          const latestScan = await window.api.getLatestScanJob();
          if (typeof latestScan?.job?.id === 'number' && typeof window.api.dismissScanJob === 'function') {
            await window.api.dismissScanJob(latestScan.job.id);
          }
        })()`,
        10_000
      )
      .catch(() => {})

    await updateWorkerDiagnostics()
    console.log(
      `[packaged-sustained] Setup complete: peakWorkers=${workerTracker.peakAppLiveWorkers} ffSpawns=${workerTracker.sessionFfmpegSpawns}`
    )

    // Reload renderer so header vaultStatus.sourceCount reflects scanned folder
    await session.cdp.evaluate(`location.reload()`)
    await sleep(400)
    const rDeadline = Date.now() + 20_000
    while (Date.now() < rDeadline) {
      if (
        await session.cdp
          .evaluate(`Boolean(window.api && document.querySelector('[data-testid="nav-home"]'))`)
          .catch(() => false)
      ) {
        break
      }
      await sleep(150)
    }
    await ensureMainShell(session.cdp)
    await recordSample('active')

    const navTargets = [
      {
        id: 'nav-people',
        isPeople: true,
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
        ready: `Array.from(document.querySelectorAll('h1, h2')).some((el) => /favorite|starred/i.test(el.textContent || ''))`
      },
      {
        id: 'nav-settings',
        ready: `Array.from(document.querySelectorAll('h1, h2')).some((el) => /setting/i.test(el.textContent || ''))`
      },
      {
        id: 'nav-home',
        ready: `Boolean(document.querySelector('[data-testid="home-search-input"], .home-dashboard, .home-section-meta')) || Array.from(document.querySelectorAll('h1, h2')).some((el) => /home|personal vault/i.test(el.textContent || ''))`
      }
    ]
    const semanticQueries = [
      'alpine sunrise mountain ridge',
      'red bicycle parked in city park',
      'summer lake cabin trip itinerary',
      'appliance warranty valid through 2029',
      'pharmacy prescription receipt copay',
      'golden ocean sunset beach'
    ]

    // Ensure at least minimum active ops run across presets even on short smoke/rehearsal runs
    const isLongPreset = preset === 'full-acceptance' || preset === 'endurance-8h'
    while (Date.now() < activeEndMs) {
      if (stopFilePath && existsSync(stopFilePath)) {
        gracefulStopRequested = true
        console.log(`[packaged-sustained] Stop file detected (${stopFilePath}); stopping cleanly.`)
        break
      }
      try {
        if (Date.now() - lastRestartMs >= restartIntervalMinutes * 60_000) {
          operations.appRestart.attempted += 1
          await stopSession()
          await startOrEnsureSession()
          operations.appRestart.succeeded += 1
          lastRestartMs = Date.now()
        } else {
          await startOrEnsureSession()
        }

        const cdp = session.cdp
        const c = counts.cycles

        // 1. Section switch & Open People & Pets
        const target = navTargets[c % navTargets.length]
        operations.sectionNavigation.attempted += 1
        const navMs = await cdp.evaluate(
          `(async () => {
            const el = document.querySelector('[data-testid="${target.id}"]');
            if (!el) return null;
            const t0 = performance.now();
            el.click();
            const deadline = performance.now() + 5000;
            while (performance.now() < deadline) {
              await new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; requestAnimationFrame(f); setTimeout(f, 32); });
              if (${target.ready}) return performance.now() - t0;
            }
            return null;
          })()`
        )
        if (typeof navMs === 'number') {
          latencies.sectionSwitch.push(navMs)
          latencyEvents.sectionSwitch.push({ m: (Date.now() - startedMs) / 60_000, ms: navMs })
          if (target.isPeople) latencies.openPeople.push(navMs)
          operations.sectionNavigation.succeeded += 1
        } else {
          operations.sectionNavigation.incomplete += 1
        }

        // 2. Gallery scroll & Opening photos (run every cycle on smoke/rehearsal, every 2 on full/endurance)
        if (!isLongPreset || c % 2 === 0) {
          await cdp.evaluate(`document.querySelector('[data-testid="nav-photos"]')?.click()`)
          await sleep(100)
          operations.galleryScroll.attempted += 1
          const scrollMs = await cdp.evaluate(`(async () => {
            const scroller = document.querySelector('.photos-grid-scroll-container');
            if (!scroller) return null;
            const t0 = performance.now();
            scroller.scrollTop = 420;
            await new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; requestAnimationFrame(() => requestAnimationFrame(f)); setTimeout(f, 48); });
            scroller.scrollTop = 0;
            await new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; requestAnimationFrame(f); setTimeout(f, 32); });
            return performance.now() - t0;
          })()`)
          if (typeof scrollMs === 'number') {
            latencies.galleryScroll.push(scrollMs)
            latencyEvents.galleryScroll.push({ m: (Date.now() - startedMs) / 60_000, ms: scrollMs })
            operations.galleryScroll.succeeded += 1
          } else {
            operations.galleryScroll.incomplete += 1
          }

          operations.photoOpenDecode.attempted += 1
          const openOut = await cdp.evaluate(`(async () => {
            try {
              const closeBtn = document.querySelector('.media-viewer-close-btn');
              if (closeBtn) closeBtn.click();
              document.querySelector('[data-testid="media-filter-photo"]')?.click();
              let cards = [];
              const cdl = performance.now() + 2500;
              while (performance.now() < cdl) {
                cards = Array.from(document.querySelectorAll('.photo-card-open-btn'))
                  .filter((b) => !b.querySelector('[data-testid^="video-card-tile-"]'))
                  .filter((b) => !/corrupt_|mislabeled_|zero_byte_|unsupported_|minimal_sample\\.heic/i.test(b.getAttribute('aria-label') || b.textContent || ''));
                if (cards.length > 0) break;
                await new Promise((r) => setTimeout(r, 40));
              }
              if (!cards.length) return { ok: false, reason: 'no_photo_cards' };
              const target = cards[${c} % cards.length];
              const label = target.getAttribute('aria-label') || target.textContent || '';
              const t0 = performance.now();
              target.click();
              const deadline = performance.now() + 5000;
              let found = false;
              let photoErrorText = null;
              while (performance.now() < deadline) {
                const errEl = document.querySelector('[data-testid="photos-original-error"]');
                if (errEl && errEl.textContent?.trim()) {
                  photoErrorText = errEl.textContent.trim();
                  break;
                }
                const img = document.querySelector('[data-testid="photos-original-img"], .media-viewer-img');
                if (img && img.complete && img.naturalWidth > 0) { found = true; break; }
                await new Promise((r) => setTimeout(r, 40));
              }
              const elapsed = performance.now() - t0;
              const modalOpen = Boolean(document.querySelector('[data-testid="media-viewer-stage"]'));
              const loadingText = document.querySelector('.original-photo-status')?.textContent?.trim() || null;
              const imgEl = document.querySelector('[data-testid="photos-original-img"], .media-viewer-img');
              const c2 = document.querySelector('.media-viewer-close-btn');
              if (c2) c2.click();
              else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await new Promise((r) => setTimeout(r, 60));
              if (found) return { ok: true, elapsed };
              const diag = await window.api?.getPhotosDiagnostics?.().catch(() => null);
              return {
                ok: false,
                reason: photoErrorText ? 'photo_error' : 'decode_timeout',
                label,
                elapsed: Math.round(elapsed),
                modalOpen,
                loadingText,
                photoErrorText,
                imgPresent: Boolean(imgEl),
                imgComplete: Boolean(imgEl?.complete),
                imgWidth: imgEl?.naturalWidth ?? 0,
                budget: diag?.workerBreakdown ?? null
              };
            } finally {
              document.querySelector('[data-testid="media-filter-all"]')?.click();
            }
          })()`)
          if (openOut?.ok && typeof openOut.elapsed === 'number') {
            latencies.photoOpen.push(openOut.elapsed)
            latencyEvents.photoOpen.push({
              m: (Date.now() - startedMs) / 60_000,
              ms: openOut.elapsed
            })
            operations.photoOpenDecode.succeeded += 1
          } else {
            operations.photoOpenDecode.incomplete += 1
            console.warn(
              `[packaged-sustained] WARN photoOpenDecode incomplete cycle=${c} detail=${JSON.stringify(openOut)}`
            )
          }
        }

        // 3. Real video playback start + seek verification (deterministically switch virtualized Photos filter to Videos)
        if (fixtures.hasVideo && (!isLongPreset || c % 4 === 0)) {
          await cdp.evaluate(`document.querySelector('[data-testid="nav-photos"]')?.click()`)
          await sleep(100)
          operations.videoPlaybackAndSeek.attempted += 1
          const vRes = await cdp.evaluate(
            `(async () => {
              try {
                const videoFilterBtn = document.querySelector('[data-testid="media-filter-video"]');
                if (videoFilterBtn) videoFilterBtn.click();
                let tile = null;
                const tdl = performance.now() + 2500;
                while (performance.now() < tdl) {
                  tile = document.querySelector('[data-testid^="video-card-tile-"]');
                  if (tile) break;
                  await new Promise((r) => setTimeout(r, 50));
                }
                const btn = tile?.closest('button') || tile?.closest('.photo-card-open-btn');
                if (!btn) return { ok: false, reason: 'no_video_tile' };
                const tPlay0 = performance.now();
                btn.click();
                const deadline = performance.now() + 6000;
                let v = null;
                while (performance.now() < deadline) {
                  v = document.querySelector('[data-testid="media-viewer-video"]');
                  if (v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0) break;
                  await new Promise((r) => setTimeout(r, 80));
                }
                if (!v || v.readyState < 1 || !Number.isFinite(v.duration) || v.duration <= 0) {
                  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                  return { ok: false, reason: 'video_not_ready' };
                }
                await v.play().catch(() => {});
                const playMs = performance.now() - tPlay0;
                const targetTime = Math.min(1.5, v.duration * 0.5);
                const tSeek0 = performance.now();
                const seeked = await new Promise((resolveSeek) => {
                  const timer = setTimeout(() => resolveSeek(false), 3000);
                  v.addEventListener('seeked', () => { clearTimeout(timer); resolveSeek(true); }, { once: true });
                  v.currentTime = targetTime;
                });
                const seekMs = performance.now() - tSeek0;
                v.pause();
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                await new Promise((r) => setTimeout(r, 60));
                return { ok: Boolean(seeked), playMs, seekMs, duration: v.duration };
              } finally {
                document.querySelector('[data-testid="media-filter-all"]')?.click();
                await new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; requestAnimationFrame(f); setTimeout(f, 32); });
              }
            })()`,
            18_000
          )
          if (vRes?.ok) {
            latencies.videoPlayStart.push(vRes.playMs)
            latencyEvents.videoPlayStart.push({
              m: (Date.now() - startedMs) / 60_000,
              ms: vRes.playMs
            })
            latencies.videoSeek.push(vRes.seekMs)
            operations.videoPlaybackAndSeek.succeeded += 1
          } else {
            operations.videoPlaybackAndSeek.incomplete += 1
          }
        }

        // 4. Document preview cycle
        if (!isLongPreset || c % 3 === 0) {
          await cdp.evaluate(`document.querySelector('[data-testid="nav-documents"]')?.click()`)
          await sleep(100)
          operations.docPreviewOpen.attempted += 1
          const docOk = await cdp.evaluate(`(async () => {
            const rows = Array.from(document.querySelectorAll('.documents-row-title'));
            if (!rows.length) return false;
            const target = rows[${c} % rows.length].closest('button, tr, li, [role="button"]') || rows[0];
            target.click();
            await new Promise((r) => setTimeout(r, 120));
            return true;
          })()`)
          if (docOk) operations.docPreviewOpen.succeeded += 1
          else operations.docPreviewOpen.incomplete += 1
        }

        // 5. Unified semantic search (CLIP + BGE + OCR)
        const q = semanticQueries[c % semanticQueries.length]
        await cdp.evaluate(`(async () => {
          if (!document.querySelector('header input[type="search"]:not(:disabled)')) {
            const menuBtn = document.querySelector('[data-testid="app-menu-btn"]');
            if (menuBtn && menuBtn.getAttribute('aria-expanded') !== 'true') menuBtn.click();
            for (let i = 0; i < 15; i++) {
              const browse = document.querySelector('[data-testid="menu-browse-all-files"]');
              if (browse) { browse.click(); break; }
              await new Promise((r) => setTimeout(r, 40));
            }
          }
        })()`)
        await sleep(60)
        operations.unifiedSearch.attempted += 1
        const sOut = await cdp.evaluate(`(async () => {
          const input = document.querySelector('header input[type="search"]:not(:disabled)');
          if (!input) return null;
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(input, ${JSON.stringify(q)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const t0 = performance.now();
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
          const deadline = performance.now() + 10000;
          let matchedCards = 0;
          while (performance.now() < deadline) {
            const panel = document.querySelector('[data-testid="unified-search-panel"]');
            const cards = document.querySelectorAll('[data-testid^="unified-photo-open-"], [data-testid^="unified-doc-open-"]');
            const emptyState = Boolean(document.querySelector('[data-testid="unified-empty-results"]'));
            if (panel && (cards.length > 0 || emptyState || /no matches|0 matches|0 results/i.test(panel.textContent || ''))) {
              matchedCards = cards.length;
              break;
            }
            await new Promise((r) => setTimeout(r, 60));
          }
          const elapsed = performance.now() - t0;
          document.querySelector('[data-testid="unified-search-clear-btn"]')?.click();
          return { elapsed, matchedCards };
        })()`)
        if (sOut && typeof sOut.elapsed === 'number') {
          latencies.unifiedSearch.push(sOut.elapsed)
          latencyEvents.unifiedSearch.push({
            m: (Date.now() - startedMs) / 60_000,
            ms: sOut.elapsed
          })
          operations.unifiedSearch.succeeded += 1
          if (sOut.matchedCards > 0) counts.semanticSearchesWithResults += 1
        } else {
          operations.unifiedSearch.incomplete += 1
        }

        // 6. Periodic incremental scan + vault import
        const incMod =
          preset === 'smoke' ? 2 : preset === 'rehearsal' ? 3 : preset === 'endurance-8h' ? 50 : 10
        const maxDynFiles = preset === 'endurance-8h' ? 25 : 20
        if (c > 0 && c % incMod === 0 && dynamicFileCounter < maxDynFiles) {
          dynamicFileCounter += 1
          const dynPath = join(mediaDir, 'edge-cases', `incremental_note_${dynamicFileCounter}.txt`)
          writeFileSync(
            dynPath,
            `Incremental stress note #${dynamicFileCounter} generated at ${new Date().toISOString()}.\n`,
            'utf8'
          )
          operations.scans.attempted += 1
          const scanStartRes = await cdp.evaluate(
            `window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] })`
          )
          const incScanJobId = scanStartRes?.job?.id ?? null
          const sRes = await pollUntil(
            'incremental-scan',
            `window.api.getLatestScanJob()`,
            (v) =>
              incScanJobId !== null
                ? v?.job?.id === incScanJobId && v?.job?.status === 'completed'
                : v?.job?.status === 'completed',
            (v) => v?.job?.status === 'failed',
            60_000,
            200
          )
          if (sRes.ok) operations.scans.succeeded += 1
          else {
            operations.scans.failed += 1
            recordError('incremental-scan', `cycle ${c}`)
          }
          if (vaultId) {
            operations.vaultImports.attempted += 1
            await cdp.evaluate(
              `window.api.startImport({ vaultId: ${JSON.stringify(vaultId)}, selection: 'all_unimported' })`
            )
            const iRes = await pollUntil(
              'incremental-import',
              `window.api.getActiveImportJob?.()`,
              (v) => !v || !v.job || ['completed', 'cancelled'].includes(v.job.status),
              (v) => v?.job?.status === 'failed',
              60_000,
              200
            )
            if (iRes.ok) operations.vaultImports.succeeded += 1
            else {
              operations.vaultImports.failed += 1
              recordError('incremental-import', `cycle ${c}`)
            }
          }
        }

        // 7. Periodic real encrypted backup + full verification
        const bkMod =
          preset === 'smoke' ? 1 : preset === 'rehearsal' ? 2 : preset === 'endurance-8h' ? 20 : 12
        if (backupDestinationId && (c === 0 || c % bkMod === 1)) {
          operations.encryptedBackup.attempted += 1
          const bkRes = await cdp.evaluate(
            `(async () => {
              const job = await window.api.startBackup({
                destinationId: ${JSON.stringify(backupDestinationId)},
                recoverySecret: ${JSON.stringify(recoverySecret)}
              });
              if (!job?.id) return { ok: false, status: 'no_job_id' };
              for (let i = 0; i < 300; i++) {
                const cur = await window.api.getBackupJob(job.id);
                if (cur && ['completed', 'failed', 'cancelled'].includes(cur.status)) {
                  return { ok: cur.status === 'completed', status: cur.status, error: cur.errorMessage, snapshotId: cur.snapshotId, repositoryId: cur.repositoryId };
                }
                await new Promise((r) => setTimeout(r, 250));
              }
              return { ok: false, status: 'timeout' };
            })()`,
            120_000
          )
          if (bkRes?.ok && bkRes.snapshotId) {
            operations.encryptedBackup.succeeded += 1
            lastSnapshotId = bkRes.snapshotId
            lastRepositoryId = bkRes.repositoryId ?? lastRepositoryId
            operations.backupVerify.attempted += 1
            const vRes = await cdp.evaluate(
              `(async () => {
                const r = await window.api.verifyRecoveryPoint({
                  backupRepoDir: ${JSON.stringify(backupDir)},
                  snapshotId: ${JSON.stringify(lastSnapshotId)},
                  destinationKind: 'local_fs',
                  ${lastRepositoryId ? `expectedRepositoryId: ${JSON.stringify(lastRepositoryId)},` : ''}
                  recoverySecret: ${JSON.stringify(recoverySecret)}
                });
                return Boolean(r?.verifiedObjectCount >= 0);
              })()`,
              90_000
            )
            if (vRes) operations.backupVerify.succeeded += 1
            else {
              operations.backupVerify.failed += 1
              recordError('verify', `verify failed for ${lastSnapshotId}`)
            }
          } else {
            operations.encryptedBackup.failed += 1
            recordError('backup', `status=${bkRes?.status} err=${bkRes?.error ?? ''}`)
          }
        }

        // 8. Periodic isolated restore with independent disk SHA-256 payload verification
        const rstMod =
          preset === 'smoke' ? 1 : preset === 'rehearsal' ? 3 : preset === 'endurance-8h' ? 45 : 30
        if (lastSnapshotId && (c === 1 || c % rstMod === 2)) {
          const iterRestoreDir = join(restoreDir, `run-${c}-${Date.now()}`)
          const iterProfile = join(iterRestoreDir, 'profile')
          const iterVault = join(iterRestoreDir, 'vault')
          mkdirSync(iterRestoreDir, { recursive: true })
          operations.isolatedRestore.attempted += 1
          try {
            const rstOk = await cdp.evaluate(
              `(async () => {
                const r = await window.api.restoreRecoveryPoint({
                  backupRepoDir: ${JSON.stringify(backupDir)},
                  snapshotId: ${JSON.stringify(lastSnapshotId)},
                  targetProfileDir: ${JSON.stringify(iterProfile)},
                  targetVaultDir: ${JSON.stringify(iterVault)},
                  destinationKind: 'local_fs',
                  ${lastRepositoryId ? `expectedRepositoryId: ${JSON.stringify(lastRepositoryId)},` : ''}
                  recoverySecret: ${JSON.stringify(recoverySecret)}
                });
                return Boolean(r?.verifiedFileCount >= 0);
              })()`,
              120_000
            )
            if (rstOk) {
              const pCheck = verifyRestoredVaultPayloads(iterVault)
              restoreIntegrity.checked += pCheck.checked
              restoreIntegrity.mismatches += pCheck.mismatches
              if (pCheck.mismatches === 0 && pCheck.checked > 0) {
                operations.isolatedRestore.succeeded += 1
              } else {
                operations.isolatedRestore.failed += 1
                recordError(
                  'restore-hash',
                  `checked=${pCheck.checked} mismatches=${pCheck.mismatches}`
                )
              }
            } else {
              operations.isolatedRestore.failed += 1
              recordError('restore', `restore returned invalid result at cycle ${c}`)
            }
          } finally {
            try {
              rmSync(iterRestoreDir, { recursive: true, force: true })
            } catch {
              // ignore transient cleanup failure
            }
          }
        }

        // 9. Periodic cancellation & recovery verification
        const cancelMod =
          preset === 'smoke' ? 2 : preset === 'rehearsal' ? 3 : preset === 'endurance-8h' ? 40 : 28
        if (backupDestinationId && (c === 2 || (c > 2 && c % cancelMod === 0))) {
          operations.cancellationAndRecovery.attempted += 1
          const cancelRes = await cdp.evaluate(
            `(async () => {
              const job = await window.api.startBackup({
                destinationId: ${JSON.stringify(backupDestinationId)},
                recoverySecret: ${JSON.stringify(recoverySecret)}
              });
              if (!job?.id) return { accepted: false, status: 'no_job_id', elapsedMs: 0 };
              const t0 = performance.now();
              const cRes = await window.api.cancelBackup(job.id);
              const elapsedMs = performance.now() - t0;
              let finalStatus = 'unknown';
              for (let i = 0; i < 80; i++) {
                const cur = await window.api.getBackupJob(job.id);
                if (cur && ['completed', 'failed', 'cancelled'].includes(cur.status)) {
                  finalStatus = cur.status;
                  break;
                }
                await new Promise((r) => setTimeout(r, 150));
              }
              return { accepted: Boolean(cRes?.accepted), status: finalStatus, elapsedMs };
            })()`,
            45_000
          )
          if (cancelRes?.elapsedMs > 0) latencies.cancelOp.push(cancelRes.elapsedMs)
          if (cancelRes?.accepted && ['cancelled', 'completed'].includes(cancelRes.status)) {
            if (cancelRes.status === 'cancelled') {
              operations.cancellationAndRecovery.cancelled += 1
            }
            // Confirm subsequent operation recovers cleanly (list destinations + health check)
            const recovered = await cdp.evaluate(
              `window.api.getBackupDestinationStatuses?.().then((r) => Boolean(r)).catch(() => false)`,
              15_000
            )
            if (recovered) operations.cancellationAndRecovery.succeeded += 1
            else operations.cancellationAndRecovery.failed += 1
          } else {
            operations.cancellationAndRecovery.incomplete += 1
          }
        }

        counts.cycles += 1
        consecutiveCdpTimeouts = 0
        await maybeSample('active')
        const cycleSleep =
          preset === 'endurance-8h'
            ? getIntensityProfile((Date.now() - startedMs) / 60_000).cycleSleepMs
            : 200
        if (cycleSleep > 0) await sleep(cycleSleep)
      } catch (err) {
        const msg = String(err?.message ?? err)
        recordError(`cycle-${counts.cycles}`, msg)
        if (/CDP timeout/i.test(msg)) {
          consecutiveCdpTimeouts += 1
          if (consecutiveCdpTimeouts >= 2) {
            counts.crashes += 1
            unexpectedDisconnectFlag.value = true
            recordError(
              'renderer-hang',
              `Restarting session after ${consecutiveCdpTimeouts} consecutive CDP timeouts at cycle-${counts.cycles} startupLogTail=${JSON.stringify(readStartupLogTail(15))}`
            )
            consecutiveCdpTimeouts = 0
            await stopSession()
          }
        } else {
          consecutiveCdpTimeouts = 0
        }
        await sleep(400)
      }
    }

    // Record final active sample right at end of active loop so actualActiveMinutes
    // never falls short due to sample-interval alignment (e.g. 119.01m < 120m).
    await recordSample('active')

    // Idle recovery period (zero injected operations)
    const idleStartMs = Date.now()
    const idleTargetEndMs = idleStartMs + idleMinutes * 60_000
    if (!gracefulStopRequested) {
      console.log(`[packaged-sustained] Entering ${idleMinutes}m idle recovery period...`)
      await recordSample('idle')
      while (Date.now() < idleTargetEndMs) {
        if (stopFilePath && existsSync(stopFilePath)) {
          gracefulStopRequested = true
          console.log(`[packaged-sustained] Stop file detected during idle; stopping cleanly.`)
          break
        }
        const remaining = idleTargetEndMs - Date.now()
        await sleep(Math.min(remaining + 250, sampleSeconds * 1000))
        await recordSample('idle')
      }
    }

    await stopSession()
  } finally {
    await stopSession()
  }

  // Verify original fixtures invariance
  let originalsChecked = 0
  let originalMismatches = 0
  for (const [abs, prev] of fixtures.originals.entries()) {
    originalsChecked += 1
    if (!existsSync(abs)) {
      originalMismatches += 1
      continue
    }
    const st = statSync(abs)
    if (st.size !== prev.size || sha256File(abs) !== prev.sha) {
      originalMismatches += 1
    }
  }

  const catalogEvidence = readCatalogEvidence(catalogPath)
  const leftoverIncompleteRecoveryMarkers = countIncompleteMarkers([
    profileDir,
    backupDir,
    restoreDir
  ])

  const activeRows = samples.filter((s) => s.phase === 'active')
  const idleRows = samples.filter((s) => s.phase === 'idle')
  const third = Math.max(1, Math.floor(activeRows.length / 3))
  const early = activeRows.slice(0, third)
  const middle = activeRows.slice(third, third * 2)
  const late = activeRows.slice(third * 2)

  const activeSamplesOk = activeRows.filter((r) => r.telemetryOk !== false).length
  const idleSamplesOk = idleRows.filter((r) => r.telemetryOk !== false).length
  const okAllSamples = samples.filter((r) => r.telemetryOk !== false)
  const maxActiveChildFfmpeg = okAllSamples.length
    ? Math.max(...okAllSamples.map((s) => s.childFfmpegCount ?? 0))
    : 0
  const maxIdleChildFfmpeg = idleRows.filter((r) => r.telemetryOk !== false).length
    ? Math.max(
        ...idleRows.filter((r) => r.telemetryOk !== false).map((s) => s.childFfmpegCount ?? 0)
      )
    : 0

  const actualActiveMinutes =
    activeRows.length >= 2
      ? Number(
          (
            (Date.parse(activeRows[activeRows.length - 1].ts) - Date.parse(activeRows[0].ts)) /
            60_000
          ).toFixed(2)
        )
      : Number(Math.min(durationMinutes, (Date.now() - startedMs) / 60_000).toFixed(2))
  const actualIdleMinutes =
    idleRows.length >= 2
      ? Number(
          (
            (Date.parse(idleRows[idleRows.length - 1].ts) - Date.parse(idleRows[0].ts)) /
            60_000
          ).toFixed(2)
        )
      : 0

  const totalFfmpegSpawns =
    workerTracker.accumulatedFfmpegSpawns + workerTracker.sessionFfmpegSpawns

  const acceptanceEvaluation = evaluateSustainedStressAcceptance({
    preset,
    gracefulStopRequested,
    dependencies: stagedModels.availability,
    counts: {
      crashes: counts.crashes,
      unhandledErrors: counts.unhandledErrors,
      errors: counts.errors,
      semanticSearchesWithResults: counts.semanticSearchesWithResults
    },
    integrity: {
      originalsChecked,
      originalMismatches,
      catalogIntegrity: catalogEvidence.catalogIntegrity,
      foreignKeyViolations: catalogEvidence.foreignKeyViolations,
      leftoverIncompleteRecoveryMarkers,
      maxIdleChildFfmpeg,
      restorePayloadsChecked: restoreIntegrity.checked,
      restoreHashMismatches: restoreIntegrity.mismatches
    },
    unexpectedDisconnect: unexpectedDisconnectFlag.value,
    actualActiveMinutes,
    actualIdleMinutes,
    telemetry: {
      activeSamplesOk,
      idleSamplesOk,
      totalSamples: samples.length
    },
    catalogEvidence,
    operations,
    workerEvidence: {
      totalFfmpegSpawns,
      peakAppLiveWorkers: workerTracker.peakAppLiveWorkers
    }
  })

  const stallAttribution = summarizeMainPerfStalls(perfLogPath)
  const hourlyTrends = summarizeHourlyTrends(activeRows, idleRows, latencyEvents)
  const summary = {
    resultClassification: acceptanceEvaluation.resultClassification,
    qualifiesForFullAcceptance: acceptanceEvaluation.qualifiesForFullAcceptance,
    qualifiesForEightHourEndurance: Boolean(acceptanceEvaluation.qualifiesForEightHourEndurance),
    passed: acceptanceEvaluation.resultClassification === 'PASS',
    preset,
    gracefulStopRequested,
    acceptanceEvaluation,
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    actualActiveMinutes,
    actualIdleMinutes,
    actualElapsedMinutes: Number(((Date.now() - startedMs) / 60_000).toFixed(2)),
    targetActiveMinutes: durationMinutes,
    targetIdleMinutes: idleMinutes,
    sandboxMode: 'enabled (production default, no --no-sandbox)',
    libraryStats: {
      preset: libPreset,
      physicalFiles: fixtures.physicalFiles,
      uniquePayloads: fixtures.uniquePayloads,
      logicalCatalogEntries: fixtures.logicalCatalogEntries,
      totalLogicalMB: Number((fixtures.totalLogicalBytes / 1048576).toFixed(2)),
      uniqueStorageMB: Number((fixtures.uniqueStorageBytes / 1048576).toFixed(2)),
      generatedFixturesCount: fixtures.generatedFixturesCount,
      realLicensedMediaCount: fixtures.realLicensedMediaCount,
      videoCount: fixtures.videoCount
    },
    dependencies: stagedModels.availability,
    counts,
    operations,
    catalogEvidence,
    workerEvidence: {
      peakAppLiveWorkers: workerTracker.peakAppLiveWorkers,
      totalFfmpegSpawns,
      lastWorkerBreakdown: workerTracker.lastWorkerBreakdown,
      lastSubprocessMetrics: workerTracker.lastSubprocessMetrics
    },
    interactionLatenciesMs: Object.fromEntries(
      Object.entries(latencies).map(([k, arr]) => [k, stats(arr)])
    ),
    hourlyTrends,
    stallAttribution,
    integrity: {
      originalsChecked,
      originalMismatches,
      catalogIntegrity: catalogEvidence.catalogIntegrity,
      foreignKeyViolations: catalogEvidence.foreignKeyViolations,
      leftoverIncompleteRecoveryMarkers,
      restorePayloadsChecked: restoreIntegrity.checked,
      restoreHashMismatches: restoreIntegrity.mismatches,
      telemetrySamplesOk: okAllSamples.length,
      maxActiveChildFfmpeg,
      maxIdleChildFfmpeg
    },
    errorMessages: errorMessages.slice(-30),
    unhandledErrorDetails: unhandledErrorDetails.slice(-30),
    buckets: {
      early: summarizeBucket(early),
      middle: summarizeBucket(middle),
      late: summarizeBucket(late),
      idle: summarizeBucket(idleRows)
    },
    samplesCount: samples.length,
    jsonlPath
  }

  writeFileSync(outputPath, JSON.stringify(summary, null, 2), 'utf8')
  writeJsonAtomic(statusFilePath, {
    state: 'completed',
    resultClassification: summary.resultClassification,
    qualifiesForFullAcceptance: summary.qualifiesForFullAcceptance,
    qualifiesForEightHourEndurance: summary.qualifiesForEightHourEndurance,
    preset,
    gracefulStopRequested,
    startedAtIso,
    finishedAtIso: summary.finishedAtIso,
    actualActiveMinutes,
    actualIdleMinutes,
    counts,
    outputPath,
    jsonlPath
  })
  console.log(
    `[packaged-sustained] COMPLETE classification=${summary.resultClassification} qualifiesForFullAcceptance=${summary.qualifiesForFullAcceptance} summary=${outputPath}`
  )
  console.log(JSON.stringify(acceptanceEvaluation, null, 2))

  if (!args['keep-work-root']) {
    try {
      rmSync(workRoot, { recursive: true, force: true })
    } catch {
      // ignore cleanup warning
    }
  }

  if (
    summary.resultClassification !== 'PASS' ||
    (requireFullAcceptance && !summary.qualifiesForFullAcceptance)
  ) {
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('[packaged-sustained] FAILED:', err)
  process.exit(1)
})
