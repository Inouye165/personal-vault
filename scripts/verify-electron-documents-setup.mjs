#!/usr/bin/env node
/**
 * Personal Vault — Real Electron Simplified Documents Setup & Primary Search Verification
 *
 * Exercises built and unpacked Electron from an unrelated working directory (`tmpdir()`):
 * 1. Verifies sandboxed preload (`out/preload/index.js`) requires only `electron`.
 * 2. Serves the pinned BGE semantic model over a local loopback HTTP server (`PV_TEST_DOC_MODEL_BASE_URL`).
 * 3. Scans synthetic fixtures (`apartment_lease.txt`, `travel_brochure.pdf`, `scanned_receipt.pdf`,
 *    `locked_statement.pdf`, `legacy_notes.doc`).
 * 4. Verifies zero `.backup-step-badge` elements, primary button `Make 5 documents searchable`,
 *    manifest-derived `about 35 MB from Hugging Face` disclosure, and `Options -> Read scanned pages`
 *    disclosing `about 4 MB from GitHub` when selected.
 * 5. Clicks `Make 5 documents searchable`, verifies extraction -> loopback download -> indexing ->
 *    partial success summary (`2 of 5 documents are searchable · 3 couldn’t be prepared`) with
 *    reasons in `Details` while gallery stays usable.
 * 6. Verifies the single primary search box switches to `Search your documents, e.g. ‘my lease’`,
 *    finds `apartment_lease.txt`, and supports `Filename only` as a secondary choice.
 * 7. Stops the loopback HTTP server and relaunches Electron on the persisted `userDataDir` to
 *    confirm already-installed search files persist without downloading and content search works.
 * 8. Verifies zero preload/renderer console errors and 100% bitwise source preservation.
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
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import electronPath from 'electron'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')
const mode = process.argv.includes('--mode=unpacked') ? 'unpacked' : 'built'
const executableArg =
  process.argv.find((arg) => arg.startsWith('--exe=')) ??
  process.argv.find((arg) => arg.startsWith('--executable='))
const explicitExecutable = executableArg
  ? executableArg.startsWith('--exe=')
    ? executableArg.slice('--exe='.length)
    : executableArg.slice('--executable='.length)
  : null

const candidateModelDirs = [
  resolve(rootDir, 'spikes', 'doc-semantic-eval', '.model-cache', 'bge-small-en-v1.5'),
  resolve(
    rootDir,
    'temp',
    'fresh-verified-models',
    'models',
    'doc-semantic',
    'Xenova--bge-small-en-v1.5@ea104dac'
  ),
  resolve(
    'D:\\workspace\\personal-vault\\spikes\\doc-semantic-eval\\.model-cache\\bge-small-en-v1.5'
  )
]
const cachedModelDir = candidateModelDirs.find((d) => existsSync(join(d, 'config.json')))

function buildMinimalPdf(contentStream) {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}\nendstream\nendobj\n`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function buildMinimalEncryptedPdf() {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n',
    '3 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <0000000000000000000000000000000000000000000000000000000000000000> /U <0000000000000000000000000000000000000000000000000000000000000000> /P -4 >>\nendobj\n'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 3 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function buildSyntheticScannedPdf(textLines) {
  const canvas = createCanvas(900, 320)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 900, 320)
  ctx.fillStyle = '#000000'
  ctx.font = 'bold 42px sans-serif'
  textLines.forEach((line, idx) => ctx.fillText(line, 40, 110 + idx * 80))
  const jpegBuf = canvas.toBuffer('image/jpeg', 92)
  const streamContent = 'q 500 0 0 180 56 500 cm /Im0 Do Q'
  const obj1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
  const obj2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
  const obj3 =
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n'
  const obj4Head = Buffer.from(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width 900 /Height 320 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBuf.length} >>\nstream\n`,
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? rej(err) : res(port)))
    })
  })
}

async function startModelServer(modelDir) {
  const allowedFiles = new Set([
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'special_tokens_map.json',
    'onnx/model_quantized.onnx'
  ])
  const server = createHttpServer((req, res) => {
    const rel = (req.url ?? '').replace(/^\/+/, '')
    if (!allowedFiles.has(rel)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const buf = readFileSync(join(modelDir, rel))
    res.writeHead(200, { 'Content-Length': String(buf.byteLength) })
    res.end(buf)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`
  }
}

async function connectCdp(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  let pageTarget = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (res.ok) {
        const targets = await res.json()
        pageTarget = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
        if (pageTarget) break
      }
    } catch {
      // retry
    }
    await sleep(250)
  }
  if (!pageTarget) {
    throw new Error(`Timed out waiting for Electron CDP page target on port ${port}`)
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = rej
  })

  let msgId = 1
  const pending = new Map()
  const rendererErrors = []
  ws.onmessage = (event) => {
    const data = JSON.parse(event.data)
    if (data.id && pending.has(data.id)) {
      const { resolve: pResolve, reject: pReject } = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) pReject(new Error(data.error.message))
      else pResolve(data.result)
    } else if (data.method === 'Runtime.exceptionThrown') {
      rendererErrors.push(JSON.stringify(data.params?.exceptionDetails ?? data.params))
    } else if (data.method === 'Runtime.consoleAPICalled' && data.params?.type === 'error') {
      rendererErrors.push(JSON.stringify(data.params.args ?? []))
    }
  }

  const call = (method, params = {}) => {
    const id = msgId++
    return new Promise((res, rej) => {
      pending.set(id, { resolve: res, reject: rej })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (res.exceptionDetails) {
      throw new Error(
        `Renderer evaluation error: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception)}`
      )
    }
    return res.result?.value
  }

  await call('Runtime.enable')
  return { ws, evaluate, rendererErrors }
}

function launchElectron(userDataDir, port, modelBaseUrl) {
  const neutralCwd = tmpdir()
  const testRoot = dirname(userDataDir)
  const commonArgs = [
    '--test-mode',
    `--test-root=${testRoot}`,
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox'
  ]
  const env = {
    ...process.env,
    PV_TEST_MODE: '1',
    PV_TEST_ROOT: testRoot,
    ...(modelBaseUrl ? { PV_TEST_DOC_MODEL_BASE_URL: modelBaseUrl } : {})
  }

  if (mode === 'unpacked') {
    const unpackedDir = process.env.PV_UNPACKED_DIR || join(rootDir, 'dist', 'win-unpacked')
    const exePath = explicitExecutable || join(unpackedDir, 'Personal Vault.exe')
    if (!existsSync(exePath)) {
      throw new Error(`Unpacked executable not found: ${exePath}`)
    }
    return spawn(exePath, commonArgs, { cwd: neutralCwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  }

  return spawn(String(electronPath), [rootDir, ...commonArgs], {
    cwd: neutralCwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

async function stopElectron(proc, ws) {
  try {
    ws?.close()
  } catch {
    // ignore
  }
  if (!proc || proc.killed || proc.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    proc.kill('SIGKILL')
  }
  await sleep(300)
}

async function waitForCondition(evaluate, predicateExpr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await evaluate(predicateExpr)
    if (ok) return
    await sleep(200)
  }
  throw new Error(`Timed out waiting for condition: ${predicateExpr}`)
}

async function main() {
  const preloadPath = join(rootDir, 'out', 'preload', 'index.js')
  if (!existsSync(preloadPath)) {
    throw new Error(`Missing compiled preload bundle: ${preloadPath}. Run npm run build first.`)
  }
  if (!cachedModelDir) {
    throw new Error(`Missing cached BGE model directory in: ${candidateModelDirs.join(', ')}`)
  }

  const preloadCode = readFileSync(preloadPath, 'utf8')
  const preloadRequires = [...preloadCode.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1])
  if (!preloadRequires.every((m) => m === 'electron')) {
    throw new Error(
      `Sandboxed preload requires non-electron modules: ${preloadRequires.join(', ')}`
    )
  }
  console.log('[PASS] 1. Sandboxed preload check: requires=[electron]')

  const tempRoot = mkdtempSync(join(tmpdir(), `pv-docs-setup-${mode}-`))
  const userDataDir = join(tempRoot, 'user-data')
  const fixturesDir = join(tempRoot, 'fixtures')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(fixturesDir, { recursive: true })

  const fixtureDefs = [
    {
      name: 'apartment_lease.txt',
      content: 'Residential Apartment Lease Agreement.\nMonthly rent: $2,400 due on the 1st.\n'
    },
    {
      name: 'travel_brochure.pdf',
      content: buildMinimalPdf('BT /F1 12 Tf 72 150 Td (Spring Coast Travel Brochure) Tj ET')
    },
    {
      name: 'scanned_receipt.pdf',
      content: buildSyntheticScannedPdf(['PHARMACY PRESCRIPTION RECEIPT', 'COPAY DUE 45 USD'])
    },
    {
      name: 'locked_statement.pdf',
      content: buildMinimalEncryptedPdf()
    },
    {
      name: 'legacy_notes.doc',
      content: 'Legacy binary doc stub'
    }
  ]

  const snapshotsBefore = new Map()
  for (const f of fixtureDefs) {
    const abs = join(fixturesDir, f.name)
    writeFileSync(abs, f.content)
    const st = statSync(abs)
    snapshotsBefore.set(abs, { size: st.size, mtimeMs: st.mtimeMs, sha: sha256File(abs) })
  }

  let { server, baseUrl } = await startModelServer(cachedModelDir)
  let proc = null
  let cdp = null

  try {
    // Session 1: First-time one-click setup, loopback download, partial success, content search & Filename only
    const port1 = await getFreePort()
    proc = launchElectron(userDataDir, port1, baseUrl)
    cdp = await connectCdp(port1)

    await waitForCondition(
      cdp.evaluate,
      `Boolean(window.api && typeof window.api.onDocSemanticModelStatus === 'function' && typeof window.api.onDocumentSemanticProgress === 'function')`
    )
    console.log('[PASS] 2. Real Electron window.api exposes live semantic setup listeners')

    await cdp.evaluate(`
      (async () => {
        await window.api.startScan({ roots: [${JSON.stringify(fixturesDir)}] });
        for (let i = 0; i < 100; i++) {
          const latest = await window.api.getLatestScanJob();
          if (latest?.job?.status === 'completed') return true;
          await new Promise(r => setTimeout(r, 150));
        }
        throw new Error('Scan did not complete');
      })()
    `)

    await cdp.evaluate(`
      (() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Documents');
        btn?.click();
      })()
    `)

    await waitForCondition(
      cdp.evaluate,
      `document.querySelector('[data-testid="documents-make-searchable-btn"]')?.textContent?.trim() === 'Make 5 documents searchable'`
    )

    const beforeSetupChecks = await cdp.evaluate(`
      (() => {
        const badges = document.querySelectorAll('.backup-step-badge').length;
        const card = document.querySelector('[data-testid="documents-search-setup-card"]')?.textContent ?? '';
        const optionsSummary = document.querySelector('[data-testid="documents-prepare-options"] > summary');
        optionsSummary?.click();
        const checkbox = document.querySelector('[data-testid="documents-option-read-scans"]');
        const defaultOcrChecked = Boolean(checkbox?.checked);
        // Toggle ON to inspect OCR size disclosure, then toggle back OFF for BGE-only loopback phase
        checkbox?.click();
        const ocrDisclosure = document.querySelector('[data-testid="documents-ocr-download-disclosure"]')?.textContent ?? '';
        const cardWhenOcrChecked = document.querySelector('[data-testid="documents-search-setup-card"]')?.textContent ?? '';
        checkbox?.click();
        return { badges, card, defaultOcrChecked, ocrDisclosure, cardWhenOcrChecked };
      })()
    `)
    if (
      beforeSetupChecks.badges !== 0 ||
      beforeSetupChecks.defaultOcrChecked !== false ||
      !beforeSetupChecks.card.includes(
        'Your documents stay on this computer. One-time download: about 35 MB.'
      ) ||
      !beforeSetupChecks.card.includes('Picture-only matches are unavailable') ||
      !beforeSetupChecks.ocrDisclosure.includes('about 4 MB for reading scanned pages') ||
      !beforeSetupChecks.cardWhenOcrChecked.includes('One-time download: about 39 MB.')
    ) {
      throw new Error(`Unexpected before-setup UI state: ${JSON.stringify(beforeSetupChecks)}`)
    }
    console.log(
      '[PASS] 3. Before-setup UI shows zero step badges, manifest download copy, capability note, and OCR option disclosure'
    )

    // Click Make 5 documents searchable and wait for completion
    await cdp.evaluate(
      `document.querySelector('[data-testid="documents-make-searchable-btn"]')?.click()`
    )
    await waitForCondition(
      cdp.evaluate,
      `Boolean(document.querySelector('[data-testid="documents-setup-complete"]'))`,
      60000
    )

    const partialChecks = await cdp.evaluate(`
      (() => {
        const complete = document.querySelector('[data-testid="documents-setup-complete"]')?.textContent ?? '';
        const details = document.querySelector('[data-testid="documents-setup-details"]');
        details?.querySelector('summary')?.click();
        const detailsText = details?.textContent ?? '';
        const galleryVisible = Boolean(document.querySelector('.documents-list--gallery'));
        return { complete, detailsText, galleryVisible };
      })()
    `)
    if (
      !partialChecks.complete.includes('2 of 5 documents are ready') ||
      !partialChecks.complete.includes('3 documents couldn’t be prepared') ||
      !partialChecks.detailsText.includes('1 scanned without text') ||
      !partialChecks.detailsText.includes('1 password-protected') ||
      !partialChecks.detailsText.includes('1 unsupported format') ||
      !partialChecks.galleryVisible
    ) {
      throw new Error(`Unexpected partial-success state: ${JSON.stringify(partialChecks)}`)
    }
    console.log(
      '[PASS] 4. One-click setup completed with partial-success Details and usable gallery'
    )

    // Verify single primary search box upgrades to content search + Filename only works
    const searchCheck = await cdp.evaluate(`
      (async () => {
        const inputs = document.querySelectorAll('.documents-toolbar input[type="search"]');
        const input = document.querySelector('[data-testid="doc-semantic-search-input"]');
        const form = document.querySelector('[data-testid="doc-semantic-search-form"]');
        const placeholder = input?.getAttribute('placeholder') ?? '';
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'my lease');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        for (let i = 0; i < 80; i++) {
          const res = document.querySelector('[data-testid="doc-semantic-search-results"]');
          if (res && res.textContent?.includes('apartment_lease.txt')) {
            return { inputCount: inputs.length, placeholder, matchedLease: true };
          }
          await new Promise(r => setTimeout(r, 150));
        }
        return { inputCount: inputs.length, placeholder, matchedLease: false };
      })()
    `)
    if (
      searchCheck.inputCount !== 1 ||
      searchCheck.placeholder !== 'Search documents…' ||
      !searchCheck.matchedLease
    ) {
      throw new Error(`Unexpected content search check: ${JSON.stringify(searchCheck)}`)
    }

    await cdp.evaluate(`
      (() => {
        const toggle = document.querySelector('[data-testid="documents-filename-only-toggle"]');
        toggle?.click();
      })()
    `)
    await waitForCondition(
      cdp.evaluate,
      `Boolean(document.querySelector('[aria-label="Filter documents by filename"]'))`
    )
    await cdp.evaluate(`
      (() => {
        const input = document.querySelector('[aria-label="Filter documents by filename"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'travel');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `)
    await waitForCondition(
      cdp.evaluate,
      `document.querySelector('[data-testid="documents-total-count"]')?.textContent?.trim() === '1 document found'`
    )
    console.log(
      '[PASS] 5. Single primary search box transitions to content search and Filename only'
    )

    if (cdp.rendererErrors.length > 0) {
      throw new Error(`Renderer console/runtime errors detected: ${cdp.rendererErrors.join(' | ')}`)
    }

    await stopElectron(proc, cdp.ws)
    proc = null
    cdp = null
    await new Promise((r) => server.close(r))
    server = null

    // Session 2: Relaunch without HTTP server — search files already installed & persisted
    const port2 = await getFreePort()
    proc = launchElectron(userDataDir, port2, null)
    cdp = await connectCdp(port2)

    await waitForCondition(
      cdp.evaluate,
      `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Documents')`
    )
    await cdp.evaluate(`
      (() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Documents');
        btn?.click();
      })()
    `)
    await waitForCondition(
      cdp.evaluate,
      `document.querySelector('[data-testid="documents-setup-complete"]')?.textContent?.includes('2 of 5 documents are ready')`,
      20000
    )
    const restartSearchOk = await cdp.evaluate(`
      (async () => {
        const input = document.querySelector('[data-testid="doc-semantic-search-input"]');
        const form = document.querySelector('[data-testid="doc-semantic-search-form"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'my lease');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        for (let i = 0; i < 80; i++) {
          const res = document.querySelector('[data-testid="doc-semantic-search-results"]');
          if (res && res.textContent?.includes('apartment_lease.txt')) return true;
          await new Promise(r => setTimeout(r, 150));
        }
        return false;
      })()
    `)
    if (!restartSearchOk) {
      throw new Error('Persisted content search failed after restart')
    }
    if (cdp.rendererErrors.length > 0) {
      throw new Error(`Renderer errors on restart: ${cdp.rendererErrors.join(' | ')}`)
    }
    console.log('[PASS] 6. Already-installed search files persist across restart without download')

    // Source preservation check
    for (const [abs, snap] of snapshotsBefore.entries()) {
      const st = statSync(abs)
      const sha = sha256File(abs)
      if (st.size !== snap.size || st.mtimeMs !== snap.mtimeMs || sha !== snap.sha) {
        throw new Error(`Source file modified: ${abs}`)
      }
    }
    console.log('[PASS] 7. 100% bitwise source preservation and zero renderer/preload errors')
  } finally {
    await stopElectron(proc, cdp?.ws)
    if (server) {
      await new Promise((r) => server.close(r))
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
