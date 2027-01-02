#!/usr/bin/env node
/**
 * Personal Vault — Reusable Contract-Strict Document Acceptance Verifier
 *
 * Exercises built or unpacked Electron in an isolated disposable temp directory
 * (never touching user catalogs or personal files) and asserts real IPC contracts:
 * 1. Native PDF, DOCX, and TXT text extraction & preview text.
 * 2. True zero-text scanned image-only PDF OCR extraction & preview text.
 * 3. Damaged/corrupt PDF failure state + getDocumentSearchExceptions() guidance.
 * 4. Classification & BGE document semantic indexing readiness (zero pending/failed/corrupt).
 * 5. Keyword and zero-lexical-overlap semantic search via BOTH unified search
 *    (searchUnifiedDocuments) and direct document semantic search (searchDocumentsSemantic).
 * 6. Live negative controls proving wrong IDs, empty results, malformed DTOs, and
 *    misclassified damaged documents fail verification deterministically.
 * 7. Restart persistence (close & relaunch without re-scanning/re-indexing).
 * 8. 100% bitwise source invariance across all 5 synthetic document fixtures.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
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
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import electronPath from 'electron'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'
import {
  assertDamagedDocumentHandled,
  assertDocumentSearchReadiness,
  assertSemanticDocumentSearchMatch,
  assertUnifiedDocumentSearchMatch,
  assertValidDocumentOcr,
  assertValidDocumentPreview
} from './lib/document-acceptance-assertions.mjs'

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function resolveModelCacheDir(envVarName, ...segments) {
  const fromEnv = process.env[envVarName]
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const localPath = resolve(rootDir, ...segments)
  if (existsSync(localPath)) return localPath
  return resolve(rootDir, '..', 'personal-vault', ...segments)
}

const cachedBgeModelDir = resolveModelCacheDir(
  'PV_TEST_DOC_MODEL_IMPORT_DIR',
  'spikes',
  'doc-semantic-eval',
  '.model-cache',
  'bge-small-en-v1.5'
)
const cachedOcrModelDir = resolveModelCacheDir(
  'PV_TEST_OCR_MODEL_IMPORT_DIR',
  'spikes',
  'ocr-eval',
  '.model-cache',
  'tessdata_fast_eng@65727574'
)

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function snapshotTree(dirPath) {
  const snap = new Map()
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) {
        const st = statSync(abs)
        snap.set(abs, {
          size: st.size,
          birthtimeMs: st.birthtimeMs,
          mtimeMs: st.mtimeMs,
          sha: sha256File(abs)
        })
      }
    }
  }
  walk(dirPath)
  return snap
}

function assertTreePreserved(dirPath, baseline) {
  const current = snapshotTree(dirPath)
  if (current.size !== baseline.size) {
    throw new Error(`Source file count changed: ${baseline.size} -> ${current.size}`)
  }
  for (const [abs, prev] of baseline.entries()) {
    const cur = current.get(abs)
    if (!cur) throw new Error(`Missing source file: ${abs}`)
    if (cur.size !== prev.size) {
      throw new Error(`Byte size changed for ${abs}: ${prev.size} -> ${cur.size}`)
    }
    if (cur.sha !== prev.sha) {
      throw new Error(`SHA-256 changed for ${abs}`)
    }
    if (Math.abs(cur.mtimeMs - prev.mtimeMs) > 0.5) {
      throw new Error(`mtimeMs changed for ${abs}: ${prev.mtimeMs} -> ${cur.mtimeMs}`)
    }
    if (Math.abs(cur.birthtimeMs - prev.birthtimeMs) > 0.5) {
      throw new Error(`birthtimeMs changed for ${abs}: ${prev.birthtimeMs} -> ${cur.birthtimeMs}`)
    }
  }
}

function buildMinimalTextPdf(text) {
  const safeText = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const stream = `BT\n/F1 14 Tf\n36 140 Td\n(${safeText}) Tj\nET\n`
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function buildMinimalDocx(paragraphText) {
  const esc = (s) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const files = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>'
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>'
    ),
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:r><w:t>${esc(paragraphText)}</w:t></w:r></w:p></w:body>` +
        '</w:document>'
    )
  }
  return Buffer.from(zipSync(files))
}

function assembleRawPdf(objects, rootObjId = 1) {
  const chunks = [Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'binary')]
  let offset = chunks[0].byteLength
  const maxId = Math.max(...objects.map((o) => o.id))
  const offsets = new Array(maxId + 1).fill(0)
  for (const obj of objects) {
    offsets[obj.id] = offset
    const header = Buffer.from(`${obj.id} 0 obj\n`, 'ascii')
    const footer = Buffer.from('\nendobj\n', 'ascii')
    chunks.push(header, obj.body, footer)
    offset += header.byteLength + obj.body.byteLength + footer.byteLength
  }
  const xrefOffset = offset
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= maxId; id += 1) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${maxId + 1} /Root ${rootObjId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'ascii'))
  return Buffer.concat(chunks)
}

function makeStreamObject(id, dictEntries, streamBytes) {
  const header = Buffer.from(
    `<< ${dictEntries} /Length ${streamBytes.byteLength} >>\nstream\n`,
    'ascii'
  )
  const footer = Buffer.from('\nendstream', 'ascii')
  return { id, body: Buffer.concat([header, streamBytes, footer]) }
}

async function buildScannedImageOnlyPdf(lines) {
  const width = 1400
  const height = 900
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#000000'
  ctx.font = 'bold 46px sans-serif'
  ctx.fillText(lines[0] ?? '', 56, 110)
  ctx.strokeStyle = '#000000'
  ctx.lineWidth = 3
  ctx.beginPath()
  ctx.moveTo(56, 140)
  ctx.lineTo(width - 56, 140)
  ctx.stroke()
  ctx.font = '38px sans-serif'
  let y = 215
  for (const line of lines.slice(1)) {
    ctx.fillText(line, 56, y)
    y += 72
  }
  const pngBytes = canvas.toBuffer('image/png')
  const meta = await sharp(pngBytes).metadata()
  const jpeg = await sharp(pngBytes).removeAlpha().jpeg({ quality: 95 }).toBuffer()
  const contentBytes = Buffer.from('q 612 0 0 792 0 0 cm /Im0 Do Q\n', 'ascii')
  return assembleRawPdf([
    { id: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii') },
    {
      id: 2,
      body: Buffer.from('<< /Type /Pages /Kids [3] /Count 1 >>'.replace('[3]', '[3 0 R]'), 'ascii')
    },
    {
      id: 3,
      body: Buffer.from(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>',
        'ascii'
      )
    },
    makeStreamObject(4, '', contentBytes),
    makeStreamObject(
      5,
      `/Type /XObject /Subtype /Image /Width ${meta.width} /Height ${meta.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`,
      jpeg
    )
  ])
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
      runtimeErrors.push(msg.params?.exceptionDetails?.text || JSON.stringify(msg.params))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
      consoleErrors.push(txt)
    }
  })

  const call = (method, params = {}) =>
    new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) {
        rej(new Error(`WebSocket closed before ${method}`))
        return
      }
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
      throw new Error(
        `CDP evaluation failed: ${
          out.exceptionDetails.exception?.description || out.exceptionDetails.text
        }`
      )
    }
    return out.result?.value
  }

  let closedOnce = false
  const close = () => {
    if (closedOnce) return
    closedOnce = true
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    } catch {
      // ignore
    }
  }

  return { evaluate, runtimeErrors, consoleErrors, close }
}

function stageModelDirIfNeeded(srcDir, destDir) {
  if (!existsSync(srcDir)) {
    throw new Error(`Required offline model cache not found: ${srcDir}`)
  }
  if (!existsSync(destDir)) {
    mkdirSync(dirname(destDir), { recursive: true })
    cpSync(srcDir, destDir, { recursive: true })
  }
  return destDir
}

function launchElectron(testRoot, userDataDir, port) {
  const stagedModelsRoot = join(testRoot, 'model-import')
  const stagedBgeDir = stageModelDirIfNeeded(cachedBgeModelDir, join(stagedModelsRoot, 'bge'))
  const stagedOcrDir = stageModelDirIfNeeded(cachedOcrModelDir, join(stagedModelsRoot, 'ocr'))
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
    PV_TEST_DOC_MODEL_IMPORT_DIR: stagedBgeDir,
    PV_TEST_OCR_MODEL_IMPORT_DIR: stagedOcrDir,
    PV_DISABLE_AUTO_UPDATE: '1',
    PV_DISABLE_AUTO_SEMANTIC_INDEX: '1',
    PV_DISABLE_AUTO_DOCUMENT_PROCESSING: '1'
  }

  let child
  if (mode === 'unpacked') {
    const unpackedDir = process.env.PV_UNPACKED_DIR || join(rootDir, 'dist', 'win-unpacked')
    const exePath = explicitExecutable || join(unpackedDir, 'Personal Vault.exe')
    if (!existsSync(exePath)) {
      throw new Error(`Unpacked executable not found: ${exePath}`)
    }
    child = spawn(exePath, commonArgs, { cwd: tmpdir(), env, stdio: 'ignore' })
  } else {
    child = spawn(String(electronPath), [rootDir, ...commonArgs], {
      cwd: tmpdir(),
      env,
      stdio: 'ignore'
    })
  }
  return child
}

async function stopElectron(proc, cdp) {
  cdp?.close()
  if (!proc || proc.killed || proc.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    proc.kill('SIGKILL')
  }
  await sleep(350)
}

function assertThrows(label, fn) {
  let threw = false
  try {
    fn()
  } catch {
    threw = true
  }
  if (!threw) {
    throw new Error(`Negative control unexpectedly PASSED: ${label}`)
  }
  console.log(`[PASS][NEG-CTRL] ${label} rejected as expected`)
}

async function verifyAllDocumentContracts(evaluate, { label, allowIdleOnRestart }) {
  const semProgress = await evaluate(`window.api.getDocumentSemanticProgress()`)
  assertDocumentSearchReadiness(semProgress, {
    minIndexedDocuments: 4,
    allowIdleOnRestart
  })
  console.log(
    `[PASS][${label}] Search readiness verified (status=${semProgress.status}, indexedDocuments=${semProgress.coverage.indexedDocuments}, unindexed=0, corrupt=0)`
  )

  const docsPage = await evaluate(`window.api.getDocumentsPage({ limit: 50, offset: 0 })`)
  if (!Array.isArray(docsPage?.items) || docsPage.items.length !== 5) {
    throw new Error(`[${label}] Expected 5 cataloged documents; got ${docsPage?.items?.length}`)
  }
  const byName = new Map(docsPage.items.map((d) => [d.fileName, d]))

  const vetDoc = byName.get('veterinary_vaccination_record.pdf')
  const insDoc = byName.get('homeowners_policy_schedule.docx')
  const txtDoc = byName.get('family_sourdough_recipe.txt')
  const ocrDoc = byName.get('scanned_passport_receipt.pdf')
  const badDoc = byName.get('damaged_corrupt_statement.pdf')
  if (!vetDoc || !insDoc || !txtDoc || !ocrDoc || !badDoc) {
    throw new Error(
      `[${label}] Missing expected fixture in catalog: ${[...byName.keys()].join(', ')}`
    )
  }

  const vetPrev = await evaluate(
    `window.api.getDocumentPreview({ fileLocationId: ${vetDoc.fileLocationId} })`
  )
  assertValidDocumentPreview(vetPrev, {
    fileLocationId: vetDoc.fileLocationId,
    expectedSubstrings: ['Dobby', 'Rabies Vaccination', 'Harbor Animal Clinic']
  })

  const insPrev = await evaluate(
    `window.api.getDocumentPreview({ fileLocationId: ${insDoc.fileLocationId} })`
  )
  assertValidDocumentPreview(insPrev, {
    fileLocationId: insDoc.fileLocationId,
    expectedSubstrings: ['Homeowners Insurance Policy', 'Deductible Schedule 8841']
  })

  const txtPrev = await evaluate(
    `window.api.getDocumentPreview({ fileLocationId: ${txtDoc.fileLocationId} })`
  )
  assertValidDocumentPreview(txtPrev, {
    fileLocationId: txtDoc.fileLocationId,
    expectedSubstrings: ['Sourdough Starter', 'Baking Temperature']
  })

  const ocrNativePrev = await evaluate(
    `window.api.getDocumentPreview({ fileLocationId: ${ocrDoc.fileLocationId} })`
  )
  if (ocrNativePrev?.preview?.extractionStatus !== 'no_text_ocr_required') {
    throw new Error(
      `[${label}] Expected scanned PDF native extractionStatus='no_text_ocr_required'; got '${ocrNativePrev?.preview?.extractionStatus}'`
    )
  }
  const ocrState = await evaluate(
    `window.api.getDocumentOcrState({ fileLocationId: ${ocrDoc.fileLocationId} })`
  )
  const ocrPreview = await evaluate(
    `window.api.getDocumentOcrPreview({ fileLocationId: ${ocrDoc.fileLocationId} })`
  )
  assertValidDocumentOcr(ocrState, ocrPreview, {
    fileLocationId: ocrDoc.fileLocationId,
    expectedSubstrings: ['PASSPORT', '7742'],
    caseInsensitive: true
  })

  const badPrev = await evaluate(
    `window.api.getDocumentPreview({ fileLocationId: ${badDoc.fileLocationId} })`
  )
  const exceptionsResp = await evaluate(`window.api.getDocumentSearchExceptions({})`)
  assertDamagedDocumentHandled(badPrev, exceptionsResp, {
    fileLocationId: badDoc.fileLocationId,
    fileName: 'damaged_corrupt_statement.pdf'
  })
  console.log(
    `[PASS][${label}] PDF, DOCX, TXT extraction, OCR PDF preview, and damaged PDF exception verified`
  )

  let gen = allowIdleOnRestart ? 50 : 1
  const keywordCases = [
    {
      query: 'Rabies Vaccination',
      doc: vetDoc,
      src: 'native',
      snippet: 'Rabies'
    },
    {
      query: 'Deductible Schedule 8841',
      doc: insDoc,
      src: 'native',
      snippet: '8841'
    },
    {
      query: 'Sourdough Starter',
      doc: txtDoc,
      src: 'native',
      snippet: 'Sourdough'
    },
    {
      query: 'PASSPORT RENEWAL 7742',
      doc: ocrDoc,
      src: 'ocr',
      snippet: '7742'
    }
  ]
  for (const kc of keywordCases) {
    const unifiedResp = await evaluate(
      `window.api.searchUnifiedDocuments({ query: ${JSON.stringify(kc.query)}, ownerSurface: 'unified', ownerGen: ${gen++}, offset: 0, limit: 10 })`
    )
    assertUnifiedDocumentSearchMatch(unifiedResp, {
      expectedFileLocationId: kc.doc.fileLocationId,
      expectedFileName: kc.doc.fileName,
      expectedTextSourceKind: kc.src,
      expectedSnippetSubstring: kc.snippet,
      caseInsensitive: true,
      requireTopRank: true
    })
  }
  console.log(`[PASS][${label}] All 4 keyword searches matched expected top-ranked documents`)

  const semanticCases = [
    { query: 'pet immunization clinic shot', doc: vetDoc, src: 'native' },
    { query: 'property casualty coverage policy', doc: insDoc, src: 'native' },
    { query: 'travel citizenship document renewal fee', doc: ocrDoc, src: 'ocr' },
    { query: 'bread fermentation flour oven recipe', doc: txtDoc, src: 'native' }
  ]
  for (const sc of semanticCases) {
    const unifiedResp = await evaluate(
      `window.api.searchUnifiedDocuments({ query: ${JSON.stringify(sc.query)}, ownerSurface: 'unified', ownerGen: ${gen++}, offset: 0, limit: 10 })`
    )
    assertUnifiedDocumentSearchMatch(unifiedResp, {
      expectedFileLocationId: sc.doc.fileLocationId,
      expectedFileName: sc.doc.fileName,
      expectedTextSourceKind: sc.src,
      requireTopRank: true
    })

    const directResp = await evaluate(
      `window.api.searchDocumentsSemantic({ query: ${JSON.stringify(sc.query)}, offset: 0, limit: 10 })`
    )
    assertSemanticDocumentSearchMatch(directResp, {
      expectedFileLocationId: sc.doc.fileLocationId,
      expectedFileName: sc.doc.fileName,
      expectedTextSourceKind: sc.src,
      requireTopRank: true
    })
  }
  console.log(
    `[PASS][${label}] All 4 zero-lexical-overlap semantic searches matched expected top-ranked documents (unified + direct)`
  )

  if (!allowIdleOnRestart) {
    const sampleUnified = await evaluate(
      `window.api.searchUnifiedDocuments({ query: 'Rabies Vaccination', ownerSurface: 'unified', ownerGen: ${gen}, offset: 0, limit: 10 })`
    )
    assertThrows('legacy flat preview DTO missing .preview', () =>
      assertValidDocumentPreview(
        { hasText: true, previewText: 'Rabies Vaccination' },
        { fileLocationId: vetDoc.fileLocationId, expectedSubstrings: ['Rabies'] }
      )
    )
    assertThrows('legacy top-level { items } DTO missing .result', () =>
      assertUnifiedDocumentSearchMatch(
        { items: sampleUnified.result.items, totalMatched: 1 },
        { expectedFileLocationId: vetDoc.fileLocationId, expectedFileName: vetDoc.fileName }
      )
    )
    assertThrows('wrong expected fileLocationId in live search result', () =>
      assertUnifiedDocumentSearchMatch(sampleUnified, {
        expectedFileLocationId: insDoc.fileLocationId,
        expectedFileName: vetDoc.fileName
      })
    )
    assertThrows('wrong expected textSourceKind in live search result', () =>
      assertUnifiedDocumentSearchMatch(sampleUnified, {
        expectedFileLocationId: vetDoc.fileLocationId,
        expectedFileName: vetDoc.fileName,
        expectedTextSourceKind: 'ocr'
      })
    )
    assertThrows('empty unified search result rejected', () =>
      assertUnifiedDocumentSearchMatch(
        { ...sampleUnified, result: { ...sampleUnified.result, items: [], totalMatched: 0 } },
        { expectedFileLocationId: vetDoc.fileLocationId, expectedFileName: vetDoc.fileName }
      )
    )
    assertThrows('damaged document falsely expected to be extracted', () =>
      assertValidDocumentPreview(badPrev, {
        fileLocationId: badDoc.fileLocationId,
        expectedSubstrings: []
      })
    )
    assertThrows('failed document progress rejected', () =>
      assertDocumentSearchReadiness(
        { ...semProgress, status: 'failed', failedItems: 1 },
        { minIndexedDocuments: 4 }
      )
    )
  }
}

async function main() {
  const testRoot = mkdtempSync(join(tmpdir(), 'pv-doc-acceptance-'))
  const userDataDir = join(testRoot, 'profile')
  const sourcesDir = join(testRoot, 'sources')
  const vaultDir = join(testRoot, 'vault')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  writeFileSync(
    join(sourcesDir, 'veterinary_vaccination_record.pdf'),
    buildMinimalTextPdf('Dobby Annual Rabies Vaccination Certificate 2026 Harbor Animal Clinic')
  )
  writeFileSync(
    join(sourcesDir, 'homeowners_policy_schedule.docx'),
    buildMinimalDocx(
      'Homeowners Insurance Policy Renewal Coverage Deductible Schedule 8841 Dwelling Protection'
    )
  )
  writeFileSync(
    join(sourcesDir, 'family_sourdough_recipe.txt'),
    'Grandma Sourdough Starter Feeding Ratios and Baking Temperature Notes.\nMix flour, water, and active starter before oven baking.\n',
    'utf8'
  )
  writeFileSync(
    join(sourcesDir, 'scanned_passport_receipt.pdf'),
    await buildScannedImageOnlyPdf([
      'PASSPORT RENEWAL RECEIPT 7742',
      'CONSULAR PROCESSING FEE PAID',
      'VALID FOR INTERNATIONAL TRAVEL'
    ])
  )
  writeFileSync(
    join(sourcesDir, 'damaged_corrupt_statement.pdf'),
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Broken', 'latin1')
  )

  const baselineTree = snapshotTree(sourcesDir)
  let proc = null
  let cdp = null

  try {
    // Launch 1: Scan, import, extract, OCR, classify, index, verify contracts + negative controls
    const port1 = await getFreePort()
    proc = launchElectron(testRoot, userDataDir, port1)
    const target1 = await waitForCdpTarget(port1)
    cdp = await connectCdp(target1.webSocketDebuggerUrl)

    await cdp.evaluate(`(async () => {
      for (let i = 0; i < 60; i++) {
        if (window.api && typeof window.api.searchUnifiedDocuments === 'function' && typeof window.api.getDocumentOcrPreview === 'function') return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('Timed out waiting for window.api');
    })()`)

    await cdp.evaluate(`(async () => {
      await window.api.initializeVault({ vaultPath: ${JSON.stringify(vaultDir)}, vaultName: 'Doc Acceptance Vault' });
      const scan = await window.api.startScan({ roots: [${JSON.stringify(sourcesDir)}] });
      if (!scan?.success) throw new Error('Scan start failed: ' + JSON.stringify(scan));
      for (let i = 0; i < 120; i++) {
        const latest = await window.api.getLatestScanJob();
        if (latest?.job?.status === 'completed') return true;
        if (latest?.job?.status === 'failed') throw new Error('Scan failed: ' + JSON.stringify(latest.job));
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error('Scan timed out');
    })()`)

    await cdp.evaluate(`(async () => {
      await window.api.startDocumentExtraction({ scope: 'all' });
      for (let i = 0; i < 160; i++) {
        const p = await window.api.getDocumentExtractionProgress();
        if (p?.status === 'completed') break;
        if (p?.status === 'failed') throw new Error('Extraction failed: ' + JSON.stringify(p));
        await new Promise((r) => setTimeout(r, 150));
      }

      const ocrImp = await window.api.importOcrModel();
      if (ocrImp?.state !== 'ready') throw new Error('OCR model import failed: ' + JSON.stringify(ocrImp));

      await window.api.startDocumentOcr({ scope: 'all' });
      for (let i = 0; i < 200; i++) {
        const p = await window.api.getDocumentOcrProgress();
        if (p?.status === 'completed') break;
        if (p?.status === 'failed') throw new Error('OCR failed: ' + JSON.stringify(p));
        await new Promise((r) => setTimeout(r, 150));
      }

      await window.api.startDocumentClassification({ scope: 'all' });
      for (let i = 0; i < 120; i++) {
        const p = await window.api.getDocumentClassificationProgress();
        if (p?.status === 'completed') break;
        if (p?.status === 'failed') throw new Error('Classification failed: ' + JSON.stringify(p));
        await new Promise((r) => setTimeout(r, 150));
      }

      const bgeImp = await window.api.importDocSemanticModel();
      if (bgeImp?.state !== 'ready') throw new Error('BGE model import failed: ' + JSON.stringify(bgeImp));

      await window.api.startDocumentSemanticIndexing({ scope: 'all' });
      for (let i = 0; i < 240; i++) {
        const p = await window.api.getDocumentSemanticProgress();
        if (p?.status === 'completed') return p;
        if (p?.status === 'failed') throw new Error('Semantic indexing failed: ' + JSON.stringify(p));
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error('Semantic indexing timed out');
    })()`)

    await verifyAllDocumentContracts(cdp.evaluate, {
      label: 'run1',
      allowIdleOnRestart: false
    })
    if (cdp.runtimeErrors.length > 0 || cdp.consoleErrors.length > 0) {
      throw new Error(
        `Unexpected renderer errors in run1: runtime=${JSON.stringify(cdp.runtimeErrors)} console=${JSON.stringify(cdp.consoleErrors)}`
      )
    }

    await stopElectron(proc, cdp)
    proc = null
    cdp = null

    // Launch 2: Restart persistence WITHOUT re-scanning or re-indexing
    const port2 = await getFreePort()
    proc = launchElectron(testRoot, userDataDir, port2)
    const target2 = await waitForCdpTarget(port2)
    cdp = await connectCdp(target2.webSocketDebuggerUrl)

    await cdp.evaluate(`(async () => {
      for (let i = 0; i < 60; i++) {
        if (window.api && typeof window.api.searchUnifiedDocuments === 'function') return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('Timed out waiting for window.api on restart');
    })()`)

    await verifyAllDocumentContracts(cdp.evaluate, {
      label: 'restart',
      allowIdleOnRestart: true
    })
    if (cdp.runtimeErrors.length > 0 || cdp.consoleErrors.length > 0) {
      throw new Error(
        `Unexpected renderer errors on restart: runtime=${JSON.stringify(cdp.runtimeErrors)} console=${JSON.stringify(cdp.consoleErrors)}`
      )
    }

    assertTreePreserved(sourcesDir, baselineTree)
    console.log(
      '[PASS] Bitwise source invariance confirmed across all 5 synthetic document fixtures'
    )
    console.log(
      '[PASS] All document acceptance checks completed cleanly (0 runtime/console errors)'
    )
  } finally {
    await stopElectron(proc, cdp)
    rmSync(testRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[FAIL] verify-electron-document-acceptance:', err?.stack || err)
  process.exit(1)
})
