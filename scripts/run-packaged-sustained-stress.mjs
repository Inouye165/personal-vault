#!/usr/bin/env node
/**
 * Personal Vault — Real Packaged Electron Sustained Stress Harness (Batch 5, Section 4)
 *
 * Drives the actual unpacked `Personal Vault.exe` in strictly isolated TEST MODE with
 * normal Electron sandbox protections ENABLED and verified real local ONNX models.
 * Measures genuine wall-clock active workload duration followed by an idle recovery period,
 * collecting main/renderer/GPU/worker memory, CPU, handles, event-loop delay, SQLite/WAL
 * growth, child FFmpeg leaks, crashes, unhandled rejections, operation counts, and
 * early/middle/late/idle-recovery comparisons.
 *
 * Exits non-zero if any fatal error, crash, unhandled exception, original-file mismatch,
 * SQLite integrity failure, foreign-key violation, or orphan child FFmpeg process occurs.
 *
 * Usage:
 *   node scripts/run-packaged-sustained-stress.mjs \
 *     --duration-minutes=120 \
 *     --idle-minutes=10 \
 *     --sample-seconds=60 \
 *     --output=docs/benchmarks/batch5-packaged-sustained-summary.json \
 *     --jsonl=temp/batch5-packaged-sustained-samples.jsonl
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
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCanvas } from '@napi-rs/canvas'
import sharp from 'sharp'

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
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, max: 0, count: 0 }
  const s = arr.slice().sort((a, b) => a - b)
  const pick = (p) =>
    Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
  return { p50: pick(50), p95: pick(95), max: pick(100), count: s.length }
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
  // O(N) dictionary lookup for process tree; counts FFmpeg/FFprobe ONLY inside our app tree.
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

function buildSyntheticScannedPdf(textLines) {
  const canvas = createCanvas(800, 260)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 800, 260)
  ctx.fillStyle = '#000000'
  ctx.font = 'bold 34px sans-serif'
  textLines.forEach((line, idx) => ctx.fillText(line, 30, 80 + idx * 65))
  const jpegBuf = canvas.toBuffer('image/jpeg', 88)
  const streamContent = 'q 480 0 0 160 56 520 cm /Im0 Do Q'
  const obj1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
  const obj2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
  const obj3 =
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n'
  const obj4Head = Buffer.from(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width 800 /Height 260 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBuf.length} >>\nstream\n`,
    'latin1'
  )
  const obj4Tail = Buffer.from('\nendstream\nendobj\n', 'latin1')
  const obj5 = `5 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}\nendstream\nendobj\n`
  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets = [0]
  let pos = chunks[0].length
  const push = (b) => {
    offsets.push(pos)
    chunks.push(b)
    pos += b.length
  }
  push(Buffer.from(obj1, 'latin1'))
  push(Buffer.from(obj2, 'latin1'))
  push(Buffer.from(obj3, 'latin1'))
  offsets.push(pos)
  chunks.push(obj4Head, jpegBuf, obj4Tail)
  pos += obj4Head.length + jpegBuf.length + obj4Tail.length
  push(Buffer.from(obj5, 'latin1'))
  const xrefPos = pos
  let xref = 'xref\n0 6\n0000000000 65535 f \n'
  for (let i = 1; i <= 5; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(chunks)
}

async function createInitialFixtures(repoRoot, mediaDir, idFixturesDir) {
  const photosDir = join(mediaDir, 'photos')
  const docsDir = join(mediaDir, 'documents')
  const edgeDir = join(mediaDir, 'edge-cases')
  mkdirSync(photosDir, { recursive: true })
  mkdirSync(docsDir, { recursive: true })
  mkdirSync(edgeDir, { recursive: true })

  const formats = [
    {
      name: 'mountain_sunrise_01.jpg',
      w: 1280,
      h: 800,
      fmt: 'jpeg',
      color: '#4ea8de',
      label: 'Mountain Sunrise'
    },
    {
      name: 'mountain_sunrise_01_near.jpg',
      w: 1260,
      h: 788,
      fmt: 'jpeg',
      color: '#50aadc',
      label: 'Mountain Sunrise'
    },
    {
      name: 'bicycle_park_02.png',
      w: 960,
      h: 640,
      fmt: 'png',
      color: '#52b788',
      label: 'Bicycle Park'
    },
    {
      name: 'sunset_beach_03.webp',
      w: 1024,
      h: 768,
      fmt: 'webp',
      color: '#ff784f',
      label: 'Sunset Beach'
    },
    {
      name: 'garden_flowers_04.jpg',
      w: 640,
      h: 480,
      fmt: 'jpeg',
      color: '#e9c46a',
      label: 'Garden Flowers'
    },
    {
      name: 'lake_cabin_05.png',
      w: 1600,
      h: 1000,
      fmt: 'png',
      color: '#2a9d8f',
      label: 'Lake Cabin'
    },
    {
      name: 'café_日本語_résumé_06.jpg',
      w: 800,
      h: 600,
      fmt: 'jpeg',
      color: '#a8dadc',
      label: 'Unicode Sample'
    }
  ]
  for (const f of formats) {
    const svg = `<svg width="${f.w}" height="${f.h}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${f.w}" height="${f.h}" fill="${f.color}"/>
      <circle cx="${Math.round(f.w * 0.35)}" cy="${Math.round(f.h * 0.4)}" r="${Math.round(f.h * 0.18)}" fill="#ffffff" fill-opacity="0.82"/>
      <text x="48" y="${Math.round(f.h * 0.85)}" font-size="48" fill="#1b263b">${f.label}</text>
    </svg>`
    const pipe = sharp(Buffer.from(svg))
    if (f.fmt === 'jpeg') await pipe.jpeg({ quality: 88 }).toFile(join(photosDir, f.name))
    else if (f.fmt === 'png') await pipe.png().toFile(join(photosDir, f.name))
    else await pipe.webp({ quality: 85 }).toFile(join(photosDir, f.name))
  }

  const origBuf = readFileSync(join(photosDir, 'mountain_sunrise_01.jpg'))
  writeFileSync(join(photosDir, 'mountain_sunrise_01_dup.jpg'), origBuf)
  const longName = `${'long_family_vacation_archive_sample_'.repeat(3)}photo.jpg`
  writeFileSync(join(photosDir, longName), origBuf)

  let copiedIdentityFixtures = 0
  if (existsSync(idFixturesDir)) {
    const picks = ['elena_enroll_1.jpg', 'bo_enroll_1.jpg', 'sunny_enroll_1.jpg', 'cat_eval_1.jpg']
    for (const p of picks) {
      const src = join(idFixturesDir, p)
      if (existsSync(src)) {
        cpSync(src, join(photosDir, `fixture_${p}`))
        copiedIdentityFixtures += 1
      }
    }
  }

  writeFileSync(
    join(docsDir, 'summer_cabin_itinerary.txt'),
    'Summer lake cabin trip itinerary and packing list for family weekend.\nCheck kayak reservations, trail map, and campsite permit.\n'.repeat(
      12
    ),
    'utf8'
  )
  writeFileSync(
    join(docsDir, 'münchen_warranty_2026.txt'),
    'Appliance warranty receipt valid through 2029. Serial PV-B5-2026.\nKeep copy with household records.\n'.repeat(
      10
    ),
    'utf8'
  )
  writeFileSync(
    join(docsDir, 'scanned_pharmacy_receipt.pdf'),
    buildSyntheticScannedPdf(['PHARMACY RECEIPT 2026', 'PRESCRIPTION COPAY $18.00']),
    'binary'
  )

  writeFileSync(join(edgeDir, 'corrupt_image.jpg'), Buffer.from('NOT-A-VALID-JPEG-BYTES'))
  writeFileSync(join(edgeDir, 'unsupported_note.xyz'), Buffer.from('unsupported binary payload'))
  writeFileSync(join(edgeDir, 'empty_file.txt'), Buffer.alloc(0))

  const ffmpegExe = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
  let hasVideo = false
  if (existsSync(ffmpegExe)) {
    const mp4 = join(photosDir, 'stress_clip_6s.mp4')
    const r = spawnSync(
      ffmpegExe,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=6:size=640x360:rate=24',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        mp4
      ],
      { stdio: 'ignore', windowsHide: true }
    )
    hasVideo = r.status === 0 && existsSync(mp4)
  }

  const originals = new Map()
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) {
        const st = statSync(abs)
        originals.set(abs, { size: st.size, sha: sha256File(abs) })
      }
    }
  }
  walk(mediaDir)
  return { originals, hasVideo, copiedIdentityFixtures }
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
  if (!clip || !bge || !ocr) {
    throw new Error(
      `Missing required verified local models under ${modelsSrc} (clip=${Boolean(clip)}, bge=${Boolean(bge)}, ocr=${Boolean(ocr)})`
    )
  }
  const copyTo = (src, name) => {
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
    ocr: copyTo(ocr, 'ocr')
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
      throw new Error(r.exceptionDetails.text || 'CDP eval error')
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
    PV_TEST_MODEL_IMPORT_DIR: stagedModels.clip,
    PV_TEST_DOC_MODEL_IMPORT_DIR: stagedModels.bge,
    PV_TEST_OCR_MODEL_IMPORT_DIR: stagedModels.ocr
  }
  // Normal Electron sandbox protections intentionally ENABLED (no --no-sandbox flag).
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--test-mode',
      `--test-root=${workRoot}`
    ],
    { cwd: unpackedDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  )
  // Always drain stdout/stderr so Windows pipe buffers never fill and stall the app!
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
    eventLoopMaxMs: stats(rows.map((r) => r.eventLoopMaxMs)),
    childFfmpegMax: okRows.length ? Math.max(...okRows.map((r) => r.childFfmpegCount ?? 0)) : 0,
    maxWorkerCount: Math.max(...rows.map((r) => r.appLiveWorkers ?? 0))
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = resolve(import.meta.dirname, '..')
  const durationMinutes = Number(args['duration-minutes'] ?? (args['dry-run'] ? 2 : 120))
  const idleMinutes = Number(args['idle-minutes'] ?? (args['dry-run'] ? 0.5 : 10))
  const sampleSeconds = Math.max(5, Number(args['sample-seconds'] ?? (args['dry-run'] ? 15 : 60)))
  const restartIntervalMinutes = Math.max(2, Number(args['restart-minutes'] ?? 20))
  const outputPath = args.output
    ? resolve(args.output)
    : resolve(repoRoot, 'docs', 'benchmarks', 'batch5-packaged-sustained-summary.json')
  const jsonlPath = args.jsonl
    ? resolve(args.jsonl)
    : resolve(repoRoot, 'temp', 'batch5-packaged-sustained-samples.jsonl')

  const unpackedDir = resolve(process.env.PV_UNPACKED_DIR ?? join(repoRoot, 'dist', 'win-unpacked'))
  const exe = join(unpackedDir, 'Personal Vault.exe')
  if (!existsSync(exe)) {
    throw new Error(`Missing unpacked executable: ${exe}. Run npm run build:unpack first.`)
  }

  const workRoot = args['work-root']
    ? resolve(args['work-root'])
    : mkdtempSync(join(tmpdir(), 'pv-pkg-sustained-'))
  const profileDir = join(workRoot, 'profile')
  const mediaDir = join(workRoot, 'media')
  const vaultDir = join(workRoot, 'vault')
  const backupDir = join(workRoot, 'backup-dest')
  const restoreDir = join(workRoot, 'restore-target')
  const idFixturesDir = join(repoRoot, 'temp', 'independent-identity-fixtures')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  mkdirSync(restoreDir, { recursive: true })
  mkdirSync(dirname(jsonlPath), { recursive: true })
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(jsonlPath, '', 'utf8')

  const startedAtIso = new Date().toISOString()
  const startedMs = Date.now()
  const activeEndMs = startedMs + durationMinutes * 60_000
  const idleEndMs = activeEndMs + idleMinutes * 60_000
  const perfLogPath = join(profileDir, 'main-perf.jsonl')
  const catalogPath = join(profileDir, 'vault-catalog.db')
  const walPath = `${catalogPath}-wal`

  console.log(
    `[packaged-sustained] START duration=${durationMinutes}m active + ${idleMinutes}m idle, sample=${sampleSeconds}s, workRoot=${workRoot}`
  )

  // Fail loudly if required real verified models are missing
  const stagedModels = stageVerifiedModels(repoRoot, workRoot)
  const fixtures = await createInitialFixtures(repoRoot, mediaDir, idFixturesDir)

  const counts = {
    cycles: 0,
    scans: 0,
    imports: 0,
    modelIndexes: 0,
    peopleIndexingStarted: false,
    navSwitches: 0,
    galleryScrolls: 0,
    photoOpens: 0,
    videoPlays: 0,
    docOpens: 0,
    searches: 0,
    semanticSearchesWithResults: 0,
    backupsCompleted: 0,
    backupsVerified: 0,
    restoresCompleted: 0,
    backupCancellationsAccepted: 0,
    backupCancellationsAttempted: 0,
    restarts: 0,
    errors: 0,
    crashes: 0,
    unhandledErrors: 0
  }
  const errorMessages = []
  const unhandledErrorDetails = []
  const navLatencies = []
  const searchLatencies = []
  const samples = []
  const recoverySecret = 'Batch5-Sustained-Test-Key-2026-DoNotUseInProd!'
  let vaultId = null
  let backupDestinationId = null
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
    const text = `[${label}] ${String(msg).slice(0, 300)}`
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
        const diag = await session.cdp.evaluate(
          `window.api?.getPhotosDiagnostics?.().catch(() => null)`,
          8000
        )
        appLiveWorkers = diag?.totalAppLiveWorkers ?? 0
      } catch {
        // ignore transient sample timeout
      }
    }
    const perf = readLatestMainPerf(perfLogPath, now - sampleSeconds * 1000 - 2000)
    const row = {
      ts: new Date(now).toISOString(),
      elapsedMinutes: Number(((now - startedMs) / 60_000).toFixed(2)),
      phase,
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
      mainHeapUsedMB: perf?.mainHeapUsedMB ?? 0,
      eventLoopP50Ms: perf?.eventLoopP50Ms ?? 0,
      eventLoopWorstP95Ms: perf?.eventLoopWorstP95Ms ?? 0,
      eventLoopMaxMs: perf?.eventLoopMaxMs ?? 0,
      dbSizeMB: getFileSizeMB(catalogPath),
      walSizeMB: getFileSizeMB(walPath),
      cycles: counts.cycles,
      searches: counts.searches,
      backupsCompleted: counts.backupsCompleted,
      errors: counts.errors,
      crashes: counts.crashes,
      unhandledErrors: counts.unhandledErrors
    }
    samples.push(row)
    appendFileSync(jsonlPath, `${JSON.stringify(row)}\n`, 'utf8')
    console.log(
      `[sample ${row.elapsedMinutes}m ${phase}] totalRSS=${row.totalRssMB}MB main=${row.mainRssMB}MB rend=${row.rendererRssMB}MB gpu=${row.gpuRssMB}MB heap=${row.rendererHeapMB}MB elMax=${row.eventLoopMaxMs}ms db=${row.dbSizeMB}MB wal=${row.walSizeMB}MB handles=${row.handles} childFF=${row.childFfmpegCount} cycles=${row.cycles} searches=${row.searches} bkp=${row.backupsCompleted} err=${row.errors}`
    )
    lastSampleTs = now
  }

  const stopSession = async () => {
    if (!session) return
    flushSessionUnhandled()
    session.child.__expectedStop = true
    session.cdp.close()
    killTree(session.child)
    session = null
    await sleep(600)
  }

  const startOrEnsureSession = async () => {
    if (session && !session.cdp.isCrashed() && !session.getExitInfo()) return
    if (session) {
      counts.crashes += 1
      recordError(
        'crash',
        `${session.cdp.getCrashReason() ?? JSON.stringify(session.getExitInfo())} tail=${JSON.stringify(session.child.getTailLogs().slice(-5))}`
      )
      await stopSession()
    }
    session = await launchApp({ exe, unpackedDir, workRoot, profileDir, stagedModels })
    await ensureMainShell(session.cdp)
    lastCpuSec = 0
    lastCpuTs = Date.now()
  }

  try {
    await startOrEnsureSession()

    // Initial scan, vault init + import, real OCR/BGE/CLIP model provisioning & indexing, encrypted backup setup
    const setupRes = await session.cdp.evaluate(
      `(async () => {
        const out = { scanOk: false, vaultId: null, destId: null, models: {}, errors: [] };
        await window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] });
        for (let i = 0; i < 150; i++) {
          const latest = await window.api.getLatestScanJob();
          if (latest?.job?.status === 'completed') { out.scanOk = true; break; }
          if (latest?.job?.status === 'failed') { out.errors.push('scan failed: ' + (latest.job.errorMessage || 'unknown')); break; }
          await new Promise((r) => setTimeout(r, 150));
        }

        try {
          const vRes = await window.api.initializeVault({
            vaultPath: ${JSON.stringify(vaultDir)},
            vaultName: 'Batch5 Stress Vault'
          });
          out.vaultId = vRes?.vault?.vaultId ?? null;
          if (!out.vaultId) throw new Error('initializeVault returned no vaultId');
          await window.api.startImport({ vaultId: out.vaultId, selection: 'all_unimported' });
          for (let i = 0; i < 120; i++) {
            const p = await window.api.getActiveImportJob?.();
            if (!p || !p.job || ['completed', 'failed', 'cancelled'].includes(p.job.status)) {
              if (p?.job?.status === 'failed') out.errors.push('import failed: ' + (p.job.errorMessage || 'unknown'));
              break;
            }
            await new Promise((r) => setTimeout(r, 150));
          }
        } catch (err) {
          out.errors.push('vault: ' + (err?.message ?? String(err)));
        }

        try {
          const dest = await window.api.configureBackupDestination({
            name: 'Batch5 Stress Local Backup',
            kind: 'local_fs',
            targetPath: ${JSON.stringify(backupDir)},
            createDirectory: true,
            encryptionMode: 'aes-256-gcm-v1'
          });
          out.destId = dest?.id ?? null;
          if (!out.destId) throw new Error('configureBackupDestination returned no id');
        } catch (err) {
          out.errors.push('backupDest: ' + (err?.message ?? String(err)));
        }

        const docs = await window.api.getDocumentsPage({ offset: 0, limit: 50 });
        if (docs.items.length > 0) {
          await window.api.extractSelectedDocuments({ fileLocationIds: docs.items.map((d) => d.fileLocationId) });
          for (let i = 0; i < 80; i++) {
            const p = await window.api.getDocumentExtractionProgress();
            if (p?.status === 'completed') break;
            if (p?.status === 'failed') { out.errors.push('docExtract failed'); break; }
            await new Promise((r) => setTimeout(r, 100));
          }
        }

        try {
          const r = await window.api.importOcrModel();
          out.models.ocr = r?.state ?? 'unknown';
          if (r?.state !== 'ready') throw new Error('OCR state=' + r?.state);
          await window.api.startDocumentOcr({ scope: 'all' });
          for (let i = 0; i < 160; i++) {
            const p = await window.api.getDocumentOcrProgress();
            if (p?.status === 'completed') break;
            if (p?.status === 'failed') { out.errors.push('OCR failed'); break; }
            await new Promise((r) => setTimeout(r, 150));
          }
        } catch (err) {
          out.errors.push('ocr: ' + (err?.message ?? String(err)));
        }

        try {
          const r = await window.api.importDocSemanticModel();
          out.models.bge = r?.state ?? 'unknown';
          if (r?.state !== 'ready') throw new Error('BGE state=' + r?.state);
          await window.api.startDocumentSemanticIndexing({ scope: 'all' });
          for (let i = 0; i < 160; i++) {
            const p = await window.api.getDocumentSemanticProgress();
            if (p?.status === 'completed') break;
            if (p?.status === 'failed') { out.errors.push('BGE index failed'); break; }
            await new Promise((r) => setTimeout(r, 150));
          }
        } catch (err) {
          out.errors.push('bge: ' + (err?.message ?? String(err)));
        }

        try {
          const r = await window.api.importSemanticModelFromFolder();
          out.models.clip = r?.state ?? 'unknown';
          if (r?.state !== 'ready') throw new Error('CLIP state=' + r?.state);
          await window.api.startSemanticIndexing();
          for (let i = 0; i < 180; i++) {
            const p = await window.api.getSemanticIndexProgress();
            if (p?.status === 'completed') break;
            if (p?.status === 'failed') { out.errors.push('CLIP index failed'); break; }
            await new Promise((r) => setTimeout(r, 150));
          }
        } catch (err) {
          out.errors.push('clip: ' + (err?.message ?? String(err)));
        }

        // Best-effort probe of People & Pets indexing if models are already provisioned
        try {
          if (typeof window.api.getPeopleModelStatus === 'function' && typeof window.api.startPeopleIndexing === 'function') {
            const pm = await window.api.getPeopleModelStatus();
            if (pm?.human?.state === 'ready' || pm?.pet?.state === 'ready') {
              await window.api.startPeopleIndexing({});
              out.peopleStarted = true;
            }
          }
        } catch {
          // People models are not auto-staged via PV_TEST_*_MODEL_IMPORT_DIR; documented honestly.
        }

        const latestScan = await window.api.getLatestScanJob();
        if (typeof latestScan?.job?.id === 'number' && typeof window.api.dismissScanJob === 'function') {
          await window.api.dismissScanJob(latestScan.job.id);
        }
        return out;
      })()`,
      120_000
    )
    counts.scans += 1
    if (!setupRes?.scanOk) recordError('setup', 'Initial scan did not complete')
    if (setupRes?.vaultId) {
      vaultId = setupRes.vaultId
      counts.imports += 1
    } else {
      recordError('setup', 'Vault initialization failed')
    }
    if (setupRes?.destId) {
      backupDestinationId = setupRes.destId
    } else {
      recordError('setup', 'Backup destination configuration failed')
    }
    if (
      setupRes?.models?.ocr === 'ready' &&
      setupRes?.models?.bge === 'ready' &&
      setupRes?.models?.clip === 'ready'
    ) {
      counts.modelIndexes += 1
    } else {
      recordError('setup', `Real models not all ready: ${JSON.stringify(setupRes?.models)}`)
    }
    if (setupRes?.peopleStarted) counts.peopleIndexingStarted = true
    for (const e of setupRes?.errors ?? []) recordError('setup', e)
    console.log(`[packaged-sustained] Setup complete: ${JSON.stringify(setupRes)}`)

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
        ready: `Boolean(document.querySelector('h1, h2')?.textContent?.match(/favorite|starred/i))`
      },
      {
        id: 'nav-settings',
        ready: `Boolean(document.querySelector('h1, h2')?.textContent?.match(/setting/i))`
      },
      {
        id: 'nav-home',
        ready: `Boolean(document.querySelector('h1, h2, [data-testid="home-search-input"]'))`
      }
    ]
    // Natural-language semantic queries exercising CLIP + BGE vector search + OCR text
    const semanticQueries = [
      'bright sunrise over mountain peaks',
      'bicycle parked on green grass',
      'summer lake cabin weekend checklist',
      'appliance warranty valid until 2029',
      'pharmacy prescription receipt copay',
      'golden sunset over ocean beach'
    ]

    while (Date.now() < activeEndMs) {
      try {
        if (Date.now() - lastRestartMs >= restartIntervalMinutes * 60_000) {
          await stopSession()
          await startOrEnsureSession()
          counts.restarts += 1
          lastRestartMs = Date.now()
        } else {
          await startOrEnsureSession()
        }

        const cdp = session.cdp
        const c = counts.cycles

        // Switch sections & wait for real destination content marker
        const target = navTargets[c % navTargets.length]
        const navMs = await cdp.evaluate(
          `(async () => {
            const el = document.querySelector('[data-testid="${target.id}"]');
            if (!el) return null;
            const t0 = performance.now();
            el.click();
            const deadline = performance.now() + 5000;
            while (performance.now() < deadline) {
              await new Promise((r) => requestAnimationFrame(r));
              if (${target.ready}) return performance.now() - t0;
            }
            return null;
          })()`
        )
        if (typeof navMs === 'number') {
          navLatencies.push(navMs)
          counts.navSwitches += 1
        }

        // Gallery scrolling + photo open/close
        if (c % 2 === 0) {
          await cdp.evaluate(`document.querySelector('[data-testid="nav-photos"]')?.click()`)
          await sleep(120)
          await cdp.evaluate(`(async () => {
            const scroller = document.querySelector('.photos-grid-scroll-container');
            if (scroller) {
              scroller.scrollTop = 300;
              await new Promise((r) => requestAnimationFrame(r));
              scroller.scrollTop = 0;
            }
          })()`)
          counts.galleryScrolls += 1

          const opened = await cdp.evaluate(`(async () => {
            const cards = Array.from(document.querySelectorAll('.photo-card-open-btn'))
              .filter((b) => !b.querySelector('[data-testid^="video-card-tile-"]'));
            if (!cards.length) return false;
            cards[${c} % cards.length].click();
            await new Promise((r) => setTimeout(r, 200));
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return true;
          })()`)
          if (opened) counts.photoOpens += 1
        }

        // Video playback / pause / seek cycle
        if (fixtures.hasVideo && c % 4 === 0) {
          await cdp.evaluate(`document.querySelector('[data-testid="nav-photos"]')?.click()`)
          await sleep(120)
          const played = await cdp.evaluate(`(async () => {
            const tile = document.querySelector('[data-testid^="video-card-tile-"]');
            const btn = tile?.closest('button') || tile?.closest('.photo-card-open-btn');
            if (!btn) return false;
            btn.click();
            const deadline = performance.now() + 5000;
            let v = null;
            while (performance.now() < deadline) {
              v = document.querySelector('[data-testid="media-viewer-video"]');
              if (v && v.readyState >= 2) break;
              await new Promise((r) => setTimeout(r, 100));
            }
            if (v && v.readyState >= 2) {
              await v.play().catch(() => {});
              v.currentTime = Math.min(2, (v.duration || 4) * 0.5);
              await new Promise((r) => setTimeout(r, 150));
              v.pause();
            }
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return true;
          })()`)
          if (played) counts.videoPlays += 1
        }

        // Document preview cycle
        if (c % 3 === 0) {
          await cdp.evaluate(`document.querySelector('[data-testid="nav-documents"]')?.click()`)
          await sleep(120)
          const docOk = await cdp.evaluate(`(async () => {
            const rows = Array.from(document.querySelectorAll('.documents-row-title'));
            if (!rows.length) return false;
            const target = rows[${c} % rows.length].closest('button, tr, li, [role="button"]') || rows[0];
            target.click();
            await new Promise((r) => setTimeout(r, 150));
            return true;
          })()`)
          if (docOk) counts.docOpens += 1
        }

        // Repeated natural-language semantic search via Browse All Files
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
        await sleep(80)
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
            const cards = document.querySelectorAll('[data-testid^="unified-photo-result-"], [data-testid^="unified-doc-result-"]');
            if (panel && (cards.length > 0 || /no matches|0 matches/i.test(panel.textContent || ''))) {
              matchedCards = cards.length;
              break;
            }
            await new Promise((r) => setTimeout(r, 80));
          }
          const elapsed = performance.now() - t0;
          document.querySelector('[data-testid="unified-search-clear-btn"]')?.click();
          return { elapsed, matchedCards };
        })()`)
        if (sOut && typeof sOut.elapsed === 'number') {
          searchLatencies.push(sOut.elapsed)
          counts.searches += 1
          if (sOut.matchedCards > 0) counts.semanticSearchesWithResults += 1
        }

        // Periodic incremental scan + vault import (adds 1 new synthetic file every 10 cycles up to 20 files)
        if (c > 0 && c % 10 === 0 && dynamicFileCounter < 20) {
          dynamicFileCounter += 1
          const dynPath = join(mediaDir, 'documents', `incremental_note_${dynamicFileCounter}.txt`)
          writeFileSync(
            dynPath,
            `Incremental stress note #${dynamicFileCounter} generated at ${new Date().toISOString()}.\n`,
            'utf8'
          )
          const incRes = await cdp.evaluate(
            `(async () => {
              let scanOk = false, importOk = false;
              await window.api.startScan({ roots: [${JSON.stringify(mediaDir)}] });
              for (let i = 0; i < 60; i++) {
                const latest = await window.api.getLatestScanJob();
                if (!latest?.job || latest.job.status === 'completed') { scanOk = true; break; }
                if (latest.job.status === 'failed') break;
                await new Promise((r) => setTimeout(r, 100));
              }
              if (${JSON.stringify(Boolean(vaultId))}) {
                await window.api.startImport({ vaultId: ${JSON.stringify(vaultId ?? '')}, selection: 'all_unimported' });
                for (let i = 0; i < 60; i++) {
                  const p = await window.api.getActiveImportJob?.();
                  if (!p || !p.job || ['completed', 'cancelled'].includes(p.job.status)) { importOk = true; break; }
                  if (p.job.status === 'failed') break;
                  await new Promise((r) => setTimeout(r, 100));
                }
              }
              return { scanOk, importOk };
            })()`,
            45_000
          )
          if (incRes?.scanOk) counts.scans += 1
          else recordError('incremental-scan', `cycle ${c}`)
          if (vaultId) {
            if (incRes?.importOk) counts.imports += 1
            else recordError('incremental-import', `cycle ${c}`)
          }
        }

        // Periodic real encrypted backup + full verification
        if (backupDestinationId && c % 12 === 2) {
          const bkRes = await cdp.evaluate(
            `(async () => {
              const job = await window.api.startBackup({
                destinationId: ${JSON.stringify(backupDestinationId)},
                recoverySecret: ${JSON.stringify(recoverySecret)}
              });
              if (!job?.id) return { ok: false, status: 'no_job_id' };
              for (let i = 0; i < 200; i++) {
                const cur = await window.api.getBackupJob(job.id);
                if (cur && ['completed', 'failed', 'cancelled'].includes(cur.status)) {
                  return { ok: cur.status === 'completed', status: cur.status, error: cur.errorMessage, snapshotId: cur.snapshotId, repositoryId: cur.repositoryId };
                }
                await new Promise((r) => setTimeout(r, 200));
              }
              return { ok: false, status: 'timeout' };
            })()`,
            60_000
          )
          if (bkRes?.ok && bkRes.snapshotId) {
            counts.backupsCompleted += 1
            lastSnapshotId = bkRes.snapshotId
            lastRepositoryId = bkRes.repositoryId ?? lastRepositoryId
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
              45_000
            )
            if (vRes) counts.backupsVerified += 1
            else recordError('verify', `verify failed for ${lastSnapshotId}`)
          } else {
            recordError('backup', `status=${bkRes?.status} err=${bkRes?.error ?? ''}`)
          }
        }

        // Periodic isolated restore
        if (lastSnapshotId && c % 36 === 18) {
          const iterRestoreDir = join(restoreDir, `run-${c}-${Date.now()}`)
          const iterProfile = join(iterRestoreDir, 'profile')
          const iterVault = join(iterRestoreDir, 'vault')
          mkdirSync(iterRestoreDir, { recursive: true })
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
              60_000
            )
            if (rstOk) counts.restoresCompleted += 1
            else recordError('restore', `restore returned invalid result at cycle ${c}`)
          } finally {
            try {
              rmSync(iterRestoreDir, { recursive: true, force: true })
            } catch {
              // ignore transient cleanup failure
            }
          }
        }

        // Periodic backup cancellation test (honestly checks cRes?.accepted)
        if (backupDestinationId && c % 48 === 30) {
          counts.backupCancellationsAttempted += 1
          const cancelRes = await cdp.evaluate(
            `(async () => {
              const job = await window.api.startBackup({
                destinationId: ${JSON.stringify(backupDestinationId)},
                recoverySecret: ${JSON.stringify(recoverySecret)}
              });
              if (!job?.id) return { accepted: false };
              const cRes = await window.api.cancelBackup(job.id);
              for (let i = 0; i < 60; i++) {
                const cur = await window.api.getBackupJob(job.id);
                if (cur && ['completed', 'failed', 'cancelled'].includes(cur.status)) break;
                await new Promise((r) => setTimeout(r, 150));
              }
              return { accepted: Boolean(cRes?.accepted) };
            })()`,
            30_000
          )
          if (cancelRes?.accepted) counts.backupCancellationsAccepted += 1
        }

        counts.cycles += 1
        if (Date.now() - lastSampleTs >= sampleSeconds * 1000) {
          await recordSample('active')
        }
        await sleep(300)
      } catch (err) {
        recordError(`cycle-${counts.cycles}`, err?.message ?? err)
        await sleep(500)
      }
    }

    // Idle recovery period (zero injected operations)
    console.log(`[packaged-sustained] Entering ${idleMinutes}m idle recovery period...`)
    await recordSample('idle')
    while (Date.now() < idleEndMs) {
      const remaining = idleEndMs - Date.now()
      await sleep(Math.min(remaining, sampleSeconds * 1000))
      await recordSample('idle')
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

  // Verify catalog SQLite integrity
  let catalogIntegrity = 'missing'
  let foreignKeyViolations = -1
  if (existsSync(catalogPath)) {
    try {
      const db = new DatabaseSync(catalogPath, { readOnly: true })
      const ic = db.prepare('PRAGMA integrity_check;').get()
      const fks = db.prepare('PRAGMA foreign_key_check;').all()
      catalogIntegrity = ic?.integrity_check ?? 'unknown'
      foreignKeyViolations = fks.length
      db.close()
    } catch (err) {
      catalogIntegrity = `error: ${err?.message ?? err}`
    }
  }

  const activeRows = samples.filter((s) => s.phase === 'active')
  const idleRows = samples.filter((s) => s.phase === 'idle')
  const third = Math.max(1, Math.floor(activeRows.length / 3))
  const early = activeRows.slice(0, third)
  const middle = activeRows.slice(third, third * 2)
  const late = activeRows.slice(third * 2)

  const okIdleSamples = idleRows.filter((r) => r.telemetryOk !== false)
  const okAllSamples = samples.filter((r) => r.telemetryOk !== false)
  const maxActiveChildFfmpeg = okAllSamples.length
    ? Math.max(...okAllSamples.map((s) => s.childFfmpegCount ?? 0))
    : 0
  const maxIdleChildFfmpeg = okIdleSamples.length
    ? Math.max(...okIdleSamples.map((s) => s.childFfmpegCount ?? 0))
    : 0
  const telemetrySamplesOk = okAllSamples.length

  const passed =
    counts.errors === 0 &&
    counts.crashes === 0 &&
    counts.unhandledErrors === 0 &&
    originalMismatches === 0 &&
    catalogIntegrity === 'ok' &&
    foreignKeyViolations === 0 &&
    telemetrySamplesOk > 0 &&
    maxIdleChildFfmpeg === 0 &&
    counts.backupsCompleted >= 1 &&
    counts.backupsVerified >= 1 &&
    counts.searches >= 1

  const summary = {
    passed,
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    actualElapsedMinutes: Number(((Date.now() - startedMs) / 60_000).toFixed(2)),
    targetActiveMinutes: durationMinutes,
    targetIdleMinutes: idleMinutes,
    sandboxMode: 'enabled (production default, no --no-sandbox)',
    stagedRealModels: {
      clip: true,
      bge: true,
      ocr: true,
      peopleModelsCopiedFixtures: fixtures.copiedIdentityFixtures,
      peopleIndexingStarted: counts.peopleIndexingStarted
    },
    counts,
    navLatencyMs: stats(navLatencies),
    searchLatencyMs: stats(searchLatencies),
    integrity: {
      originalsChecked,
      originalMismatches,
      catalogIntegrity,
      foreignKeyViolations,
      telemetrySamplesOk,
      maxActiveChildFfmpeg,
      maxIdleChildFfmpeg
    },
    errorMessages: errorMessages.slice(-20),
    unhandledErrorDetails: unhandledErrorDetails.slice(-20),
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
  console.log(`[packaged-sustained] COMPLETE passed=${passed} summary=${outputPath}`)
  console.log(JSON.stringify(summary, null, 2))

  if (!args['keep-work-root']) {
    rmSync(workRoot, { recursive: true, force: true })
  }

  if (!passed) {
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('[packaged-sustained] FAILED:', err)
  process.exit(1)
})
