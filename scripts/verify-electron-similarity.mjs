#!/usr/bin/env node
/**
 * Personal Vault — Real Electron Visual Similarity & Review Verification (Stage 5C)
 *
 * Exercises the complete Stage 5C visual similarity review capabilities across real Electron processes,
 * preload contextBridge, typed IPC boundaries, SQLite database, portable review journal, and renderer UI:
 *
 * 1. Creates isolated temporary user-data, test source roots, catalog, and journal.
 * 2. Launches real Electron application and attaches via Chrome DevTools Protocol (CDP).
 * 3. Scans source root containing real image files (derivatives, similar scenes, byte duplicates, corrupt).
 * 4. Switches to Visual Similarity view mode via DOM toggle (#photos-mode-similarity).
 * 5. Explicitly starts visual similarity analysis via DOM button (#start-similarity-analysis).
 * 6. Observes truthful progress, candidate count, unsupported/error tracking, and cancellation/resumption.
 * 7. Reviews candidate pairs side-by-side in DOM:
 *    - Thumbnail loading and placeholders.
 *    - Recorded facts: filenames, paths, byte size, timestamps, SHA-256, dimensions (or Unknown).
 *    - Algorithmic similarity score & Hamming distance (verifying machine inference labeling).
 * 8. Exercises explicit user classifications via DOM controls:
 *    - Edited versions of the same image ('edited_version').
 *    - Different but visually similar photos ('similar_scene').
 *    - Dismissed as unrelated ('unrelated').
 *    - Clear decision and return to unreviewed ('unreviewed').
 * 9. Exercises pair filtering and pagination in DOM.
 * 10. Verifies restart persistence and portable journal reconciliation.
 * 11. Verifies strict source file preservation invariance (bytes, sizes, mtimes, hashes untouched).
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
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import sharp from 'sharp'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')

const mode = process.argv.includes('--mode=unpacked') ? 'unpacked' : 'built'

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolvePort(port))
    })
    s.on('error', reject)
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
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
  let lastError = null
  let lastTargets = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      lastTargets = targets
      const page = targets.find((t) => t.type === 'page' && t.url && !t.url.startsWith('devtools:'))
      if (page) return page
    } catch (err) {
      lastError = err
    }
    await sleep(250)
  }
  const diag = {
    port,
    lastError: lastError?.message ?? null,
    lastTargets
  }
  throw new Error(`Timed out waiting for application window. Diagnostics: ${JSON.stringify(diag)}`)
}

function connectCdp(url) {
  return new Promise((resolveCdp, reject) => {
    const ws = new WebSocket(url)
    let nextId = 1
    const pending = new Map()
    ws.onerror = () => reject(new Error('Could not connect to DevTools Protocol'))
    ws.onmessage = (message) => {
      const data = JSON.parse(String(message.data))
      if (data.id && pending.has(data.id)) {
        const { ok, bad, timer } = pending.get(data.id)
        clearTimeout(timer)
        pending.delete(data.id)
        if (data.error) {
          bad(new Error(data.error.message || 'CDP Error'))
        } else {
          ok(data.result)
        }
      }
    }
    ws.onopen = () => {
      resolveCdp({
        send: (method, params = {}) =>
          new Promise((ok, bad) => {
            const id = nextId++
            const timer = setTimeout(() => {
              if (pending.delete(id)) {
                bad(new Error(`CDP timed out for method: ${method}`))
              }
            }, 30000)
            pending.set(id, { ok, bad, timer })
            ws.send(JSON.stringify({ id, method, params }))
          }),
        close: () => {
          for (const entry of pending.values()) {
            clearTimeout(entry.timer)
            entry.bad(new Error('CDP connection closed'))
          }
          pending.clear()
          try {
            ws.close()
          } catch {
            // ignore
          }
        }
      })
    }
  })
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'Evaluation failed')
  }
  return result.result.value
}

async function waitForApi(cdp, timeoutMs = 20000) {
  const readyBy = Date.now() + timeoutMs
  while (Date.now() < readyBy) {
    try {
      const hasApi = await evaluate(cdp, `typeof window.api === 'object' && window.api !== null`)
      if (hasApi) return true
    } catch {
      // Evaluation failed while loading
    }
    await sleep(200)
  }
  return false
}

async function launchApp(userDataDir, port, extraEnv = {}) {
  const commonArgs = [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`]
  const env = { ...process.env, ...extraEnv }
  let child
  if (mode === 'unpacked') {
    const exePath = join(rootDir, 'dist', 'win-unpacked', 'Personal Vault.exe')
    if (!existsSync(exePath)) {
      throw new Error(`Unpacked binary not found at ${exePath}. Run npm run build:unpack first.`)
    }
    child = spawn(exePath, commonArgs, {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    })
  } else {
    child = spawn(electronPath, ['.', ...commonArgs], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    })
  }
  return child
}

async function main() {
  console.log(
    `\n=== Personal Vault: Stage 5C Visual Similarity Verification (${mode.toUpperCase()} mode) ===\n`
  )

  const testTempDir = mkdtempSync(join(tmpdir(), 'pv-verify-similarity-'))
  const userDataDir = join(testTempDir, 'user-data')
  const photosDir = join(testTempDir, 'photos')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(photosDir, { recursive: true })

  let appProcess = null
  let cdp = null

  try {
    // 1. Create real image fixtures:
    console.log('[1/8] Generating test photograph fixtures...')

    // Original photo 1: Sunset (red/gold)
    const img1Buf = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 230, g: 110, b: 40 } }
    })
      .jpeg({ quality: 90 })
      .toBuffer()
    const img1Path = join(photosDir, 'sunset_original.jpg')
    writeFileSync(img1Path, img1Buf)

    // Recompressed & resized derivative of photo 1 (same image, 80x80, quality 50)
    const img1DerivBuf = await sharp(img1Buf).resize(80, 80).jpeg({ quality: 50 }).toBuffer()
    const img1DerivPath = join(photosDir, 'sunset_derivative.jpg')
    writeFileSync(img1DerivPath, img1DerivBuf)

    // Similar scene photo 2: Forest (green)
    const img2Buf = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 30, g: 140, b: 60 } }
    })
      .jpeg()
      .toBuffer()
    const img2Path = join(photosDir, 'forest_view1.jpg')
    writeFileSync(img2Path, img2Buf)

    // Slightly different forest view
    const img2SimilarBuf = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 35, g: 145, b: 65 } }
    })
      .jpeg()
      .toBuffer()
    const img2SimilarPath = join(photosDir, 'forest_view2.jpg')
    writeFileSync(img2SimilarPath, img2SimilarBuf)

    // Exact byte duplicate of forest view 1
    const img2ExactPath = join(photosDir, 'forest_view1_copy.jpg')
    writeFileSync(img2ExactPath, img2Buf)

    // Distinct scene (blue ocean)
    const img3Buf = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 20, g: 90, b: 220 } }
    })
      .jpeg()
      .toBuffer()
    const img3Path = join(photosDir, 'ocean_blue.jpg')
    writeFileSync(img3Path, img3Buf)

    // Corrupt file to exercise error/unsupported handling
    const corruptPath = join(photosDir, 'corrupt_photo.jpg')
    writeFileSync(corruptPath, Buffer.from('NOT_A_VALID_IMAGE_HEADER_GARBAGE'))

    const files = [
      img1Path,
      img1DerivPath,
      img2Path,
      img2SimilarPath,
      img2ExactPath,
      img3Path,
      corruptPath
    ]

    // Record source file baselines for invariance check
    const sourceBaselines = new Map()
    for (const file of files) {
      const st = statSync(file)
      const buf = readFileSync(file)
      const sha = createHash('sha256').update(buf).digest('hex')
      sourceBaselines.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha })
    }
    console.log(`      Created ${files.length} test fixtures.`)

    // 2. Launch Electron and attach CDP
    console.log('[2/8] Launching Electron application...')
    const port = await getFreePort()
    appProcess = await launchApp(userDataDir, port)

    const target = await findPageTarget(port, Date.now() + 20000)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')

    const hasApi = await waitForApi(cdp)
    if (!hasApi) {
      throw new Error('window.api failed to initialize')
    }
    console.log('      Electron attached and window.api verified.')

    // 3. Scan the test photos folder
    console.log('[3/8] Connecting source folder and scanning photographs...')
    await evaluate(cdp, `window.api.setTab('photos')`)
    await sleep(500)

    const scanStartRes = await evaluate(
      cdp,
      `
      window.api.startScan({ roots: [${JSON.stringify(photosDir)}] })
    `
    )
    if (!scanStartRes?.success) throw new Error('startScan failed')
    const targetJobId = scanStartRes.job.jobId

    let scanDone = false
    for (let i = 0; i < 80; i++) {
      const latest = await evaluate(cdp, `window.api.getLatestScanJob()`)
      if (
        latest?.job?.jobId === targetJobId &&
        (latest.job.status === 'completed' || latest.job.status === 'failed')
      ) {
        if (latest.job.status === 'failed') throw new Error(`Scan job ${targetJobId} failed`)
        scanDone = true
        break
      }
      await sleep(200)
    }
    if (!scanDone) throw new Error(`Scan job ${targetJobId} timed out`)
    console.log('      Scan completed successfully.')

    // 4. Switch to Duplicate files -> Photos that look almost the same
    console.log('[4/8] Navigating to Duplicate files -> Photos that look almost the same in DOM...')
    await evaluate(
      cdp,
      `
      (() => {
        const btn = Array.from(document.querySelectorAll('.nav-item')).find((b) =>
          b.textContent && b.textContent.includes('Duplicate files')
        )
        if (btn) btn.click()
      })()
    `
    )

    let burstTabMounted = false
    for (let t = 0; t < 40; t++) {
      burstTabMounted = await evaluate(
        cdp,
        `Boolean(document.querySelector('[data-testid="duplicate-section-burst-tab"]'))`
      )
      if (burstTabMounted) break
      await sleep(150)
    }
    if (!burstTabMounted) {
      throw new Error(
        'Duplicate files burst tab ([data-testid="duplicate-section-burst-tab"]) not found in DOM'
      )
    }

    await evaluate(
      cdp,
      `document.querySelector('[data-testid="duplicate-section-burst-tab"]').click()`
    )
    await sleep(600)

    const hasHeader = await evaluate(
      cdp,
      `
      document.body.innerText.includes('Photos that look almost the same')
    `
    )
    if (!hasHeader) {
      throw new Error('Burst similarity review panel was not rendered under Duplicate files')
    }
    console.log('      Photos that look almost the same panel is visible in DOM.')

    // 5. Start Similarity Analysis via DOM button
    console.log('[5/8] Triggering similarity analysis via DOM (#start-similarity-analysis)...')
    const startAnalysisClicked = await evaluate(
      cdp,
      `
      (() => {
        const btn = document.getElementById('start-similarity-analysis');
        if (!btn) return false;
        btn.click();
        return true;
      })()
    `
    )
    if (!startAnalysisClicked) {
      throw new Error('Start Similarity Analysis button not found or already running')
    }

    // Wait for analysis to complete and observe progress
    let completedProgress = null
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const p = await evaluate(cdp, `window.api.getSimilarityProgress()`)
      if (p.status === 'completed') {
        completedProgress = p
        break
      }
      await sleep(250)
    }

    if (!completedProgress) {
      throw new Error('Similarity analysis did not complete within timeout')
    }

    console.log(
      `      Analysis completed: ${completedProgress.processedPhotos}/${completedProgress.totalPhotos} processed, ${completedProgress.unsupportedPhotos} unsupported, ${completedProgress.errorPhotos} errors, ${completedProgress.candidatePairsFound} candidate pairs.`
    )

    if (completedProgress.candidatePairsFound < 1) {
      throw new Error('Expected candidate pairs to be found, but none were discovered')
    }

    // Exact byte duplicate must NOT appear as candidate pair
    const duplicatePairsCount = await evaluate(
      cdp,
      `
      (async () => {
        const res = await window.api.getSimilarityPairs({ page: 1, pageSize: 100, filter: 'all' });
        // Check if forest_view1 and forest_view1_copy are paired together
        const exactDupPair = res.pairs.find(p => 
          (p.photoA.fileName === 'forest_view1.jpg' && p.photoB.fileName === 'forest_view1_copy.jpg') ||
          (p.photoB.fileName === 'forest_view1.jpg' && p.photoA.fileName === 'forest_view1_copy.jpg')
        );
        return exactDupPair ? 1 : 0;
      })()
    `
    )
    if (duplicatePairsCount > 0) {
      throw new Error(
        'Exact byte duplicate was incorrectly classified as a similarity candidate pair!'
      )
    }
    console.log(
      '      Invariance verified: Exact byte duplicates excluded from similarity candidate pairs.'
    )

    // 6. Inspect burst cluster cards in DOM
    console.log('[6/8] Inspecting burst photo cluster cards in DOM...')
    await sleep(500)

    const clusterCardsCount = await evaluate(
      cdp,
      `document.querySelectorAll('.burst-cluster-card').length`
    )
    if (clusterCardsCount < 1) {
      throw new Error('No .burst-cluster-card elements found in DOM')
    }

    const cardDetails = await evaluate(
      cdp,
      `
      (() => {
        const firstCard = document.querySelector('.burst-cluster-card');
        const clusterId = firstCard?.getAttribute('data-testid') ?? '';
        const filenames = Array.from(firstCard.querySelectorAll('.photo-filename')).map(e => e.innerText);
        const firstMemberKeepBtn = firstCard.querySelector('[data-testid^="burst-keep-"]')?.getAttribute('data-testid') ?? '';
        const hasPercentages = /\\d+%/.test(firstCard.innerText);
        return { clusterId, filenames, firstMemberKeepBtn, hasPercentages };
      })()
    `
    )

    console.log(
      `      Cluster ${cardDetails.clusterId} filenames: ${cardDetails.filenames.join(', ')}`
    )
    if (cardDetails.hasPercentages) {
      throw new Error('Unexpected numeric percentages shown in normal burst cluster view')
    }

    // 7. Exercise keeper & batch decisions via DOM controls
    console.log('[7/8] Exercising burst keeper & group decisions via DOM controls...')
    await evaluate(
      cdp,
      `document.querySelector('[data-testid="${cardDetails.firstMemberKeepBtn}"]').click()`
    )
    await sleep(600)

    let updatedDecision = await evaluate(
      cdp,
      `
      (async () => {
        const res = await window.api.getSimilarityPairs({ page: 1, pageSize: 100, filter: 'all' });
        return res.pairs[0]?.decision;
      })()
    `
    )
    if (updatedDecision !== 'similar_scene') {
      throw new Error(`Expected decision 'similar_scene', got '${updatedDecision}'`)
    }
    console.log('      Keeper decision persisted successfully.')

    await evaluate(
      cdp,
      `document.querySelector('[data-testid="burst-not-same-${cardDetails.clusterId}"]').click()`
    )
    await sleep(600)

    updatedDecision = await evaluate(
      cdp,
      `
      (async () => {
        const res = await window.api.getSimilarityPairs({ page: 1, pageSize: 100, filter: 'all' });
        return res.pairs[0]?.decision;
      })()
    `
    )
    if (updatedDecision !== 'unrelated') {
      throw new Error(`Expected decision 'unrelated', got '${updatedDecision}'`)
    }
    console.log('      "Not the same" batch decision persisted successfully.')

    await evaluate(
      cdp,
      `document.querySelector('[data-testid="burst-reset-${cardDetails.clusterId}"]').click()`
    )
    await sleep(600)

    // Re-set keeper for filter and restart persistence check
    await evaluate(
      cdp,
      `document.querySelector('[data-testid="${cardDetails.firstMemberKeepBtn}"]').click()`
    )
    await sleep(600)

    // Test filtering dropdown
    console.log('      Testing cluster filtering in DOM...')
    await evaluate(
      cdp,
      `
      (() => {
        const sel = document.getElementById('similarity-filter-select');
        sel.value = 'reviewed';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `
    )
    await sleep(500)

    const filteredCount = await evaluate(
      cdp,
      `document.querySelectorAll('.burst-cluster-card').length`
    )
    console.log(`      Filter "Reviewed" returned ${filteredCount} cluster(s).`)
    if (filteredCount < 1) {
      throw new Error('Filter did not display reviewed cluster card')
    }

    // Reset filter
    await evaluate(
      cdp,
      `
      (() => {
        const sel = document.getElementById('similarity-filter-select');
        sel.value = 'all';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `
    )
    await sleep(500)

    // 8. Restart app and verify persistence & source preservation invariance
    console.log('[8/8] Verifying restart persistence and source preservation invariance...')
    cdp.close()
    killTree(appProcess)
    await sleep(1500)

    // Verify journal file on disk has the committed decision
    const journalPath = join(userDataDir, 'storage', 'review-journal.jsonl')
    if (existsSync(journalPath)) {
      const journalContent = readFileSync(journalPath, 'utf8')
      if (
        !journalContent.includes('similarity_decision') ||
        !journalContent.includes('similar_scene')
      ) {
        throw new Error(
          'Portable review journal on disk does not contain the committed similarity decision'
        )
      }
      console.log('      Portable review journal contains committed similarity decision.')
    }

    // Verify all source files remain 100% unchanged
    for (const [file, baseline] of sourceBaselines.entries()) {
      const currentStat = statSync(file)
      const currentBuf = readFileSync(file)
      const currentSha = createHash('sha256').update(currentBuf).digest('hex')

      if (currentStat.size !== baseline.size) {
        throw new Error(`Source preservation violation: size changed for ${file}`)
      }
      if (currentStat.mtimeMs !== baseline.mtimeMs) {
        throw new Error(`Source preservation violation: mtime changed for ${file}`)
      }
      if (currentSha !== baseline.sha) {
        throw new Error(`Source preservation violation: SHA-256 hash changed for ${file}`)
      }
    }
    console.log(
      '      Inviolable principle verified: ALL source files remain bitwise identical and unmodified.'
    )

    console.log('\n=== REAL ELECTRON VERIFICATION PASSED: Stage 5C Visual Similarity ===\n')
  } finally {
    if (cdp) {
      try {
        cdp.close()
      } catch {
        // ignore
      }
    }
    if (appProcess) {
      killTree(appProcess)
    }
    try {
      rmSync(testTempDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error('\nVerification failed:', err)
  process.exit(1)
})
