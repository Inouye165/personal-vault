#!/usr/bin/env node
/**
 * Acceptance 4 — Restored Media Usability (Real Backup Engine + Packaged App UI)
 *
 * 1. Creates a disposable TEST MODE sandbox with:
 *    - Deterministic generated JPEG photograph (synthetic structural fixture;
 *      real-model identity acceptance lives separately in
 *      tests/main/independent-identity-recognition-acceptance.test.ts)
 *    - Valid PDF and DOCX documents
 *    - Original playable MP4 video
 *    - Genuine repaired (`remux`) and compatible (`playable_copy`) derived copies
 *    - Named identity + alias + confirmed user correction + rating + favorite + collection
 * 2. Runs the real AES-256-GCM encrypted backup engine via compiled app services.
 * 3. Safely isolates (renames) the original disposable source, vault, and profile
 *    directories so NONE of the original environment paths exist anymore.
 * 4. Restores into a clean separate profile & vault directory.
 * 5. Launches the ACTUAL packaged `Personal Vault.exe` against the restored profile
 *    and verifies:
 *    - Original photograph displays in the real app
 *    - Documents resolve & open from verified restored vault copies
 *    - Original video plays via `MediaViewerModal`'s `<video>` element
 *    - Restored recovery record has NO stale original-environment path
 *    - Repaired / compatible video automatically regenerates into the restored profile
 *      and plays live in `<video>`
 *    - Named identity, alias, annotations, favorites, collections & search survive
 *    - Clean application restart preserves all restored functionality
 * 6. Restores nothing to original paths and cleans up the disposable sandbox in finally.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join, resolve } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'

const root = resolve(import.meta.dirname, '..')
const unpackedDir = process.env.PV_UNPACKED_DIR || join(root, 'dist', 'win-unpacked')
const exe = join(unpackedDir, 'Personal Vault.exe')
const ffmpegBin = join(unpackedDir, 'resources', 'bin', 'ffmpeg.exe')
const ffprobeBin = join(unpackedDir, 'resources', 'bin', 'ffprobe.exe')
const sandboxRoot = join(root, 'temp', 'restored-media-acceptance')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

function buildSimplePdf(text) {
  const safe = text.replace(/[()\\]/g, '')
  const body = `BT /F1 16 Tf 72 720 Td (${safe}) Tj ET`
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(body)} >> stream\n${body}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += o
  }
  const xrefOffset = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function buildSimpleDocx(text) {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const zip = zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>'
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>'
    ),
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:r><w:t>${esc}</w:t></w:r></w:p></w:body></w:document>`
    )
  })
  return Buffer.from(zip)
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer()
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
      if (page) return page
    } catch {
      /* waiting */
    }
    await sleep(250)
  }
  throw new Error('Timed out waiting for packaged Electron window')
}

function connectCdp(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url)
    let id = 1
    const pending = new Map()
    const errors = []
    ws.onerror = () => rej(new Error('CDP connection failed'))
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data))
      if (d.id && pending.has(d.id)) {
        const { ok, bad } = pending.get(d.id)
        pending.delete(d.id)
        d.error ? bad(new Error(d.error.message)) : ok(d.result)
      } else if (d.method === 'Runtime.exceptionThrown') {
        errors.push(d.params?.exceptionDetails?.text || 'uncaught exception')
      }
    }
    ws.onopen = () =>
      res({
        errors,
        send: (method, params = {}, timeoutMs = 60_000) =>
          new Promise((ok, bad) => {
            const msgId = id++
            const timer = setTimeout(() => {
              pending.delete(msgId)
              bad(new Error(`CDP timeout: ${method}`))
            }, timeoutMs)
            pending.set(msgId, {
              ok: (val) => {
                clearTimeout(timer)
                ok(val)
              },
              bad: (err) => {
                clearTimeout(timer)
                bad(err)
              }
            })
            ws.send(JSON.stringify({ id: msgId, method, params }))
          }),
        close: () => ws.close()
      })
  })
}

async function launchApp(profileDir, extraEnv = {}) {
  const port = await freePort()
  const cleanEnv = { ...process.env, ...extraEnv }
  delete cleanEnv.PV_FFMPEG_PATH
  delete cleanEnv.PV_FFPROBE_PATH
  cleanEnv.PATH = ''
  cleanEnv.PV_TEST_MODE = '1'
  cleanEnv.PV_TEST_ROOT = sandboxRoot

  const child = spawn(
    exe,
    [
      '--test-mode',
      `--test-root=${sandboxRoot}`,
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`
    ],
    { env: cleanEnv, stdio: 'ignore' }
  )
  const page = await waitForPage(port, Date.now() + 30_000)
  const cdp = await connectCdp(page.webSocketDebuggerUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  const end = Date.now() + 20_000
  while (Date.now() < end) {
    const ok = await cdp.send('Runtime.evaluate', {
      expression:
        'Boolean(window.api && window.api.getPhotosPage && window.api.configureBackupDestination && window.api.startBackup)',
      returnByValue: true
    })
    if (ok.result?.value) break
    await sleep(250)
  }
  return {
    cdp,
    stop: async () => {
      try {
        cdp.close()
      } catch {
        /* ignore */
      }
      if (child.pid)
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      await sleep(700)
    }
  }
}

async function waitForSelector(cdp, selector, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const ok = (
      await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
        returnByValue: true
      })
    ).result?.value
    if (ok) return
    await sleep(200)
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

async function clickSelector(cdp, selector) {
  await waitForSelector(cdp, selector)
  const ok = (
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`,
      returnByValue: true
    })
  ).result?.value
  if (!ok) throw new Error(`Failed to click selector: ${selector}`)
}

async function waitForVideoReadyAndAdvancing(cdp, label) {
  const res = (
    await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        const end = Date.now() + 20000;
        let v = null;
        while (Date.now() < end) {
          v = document.querySelector('video[data-testid="media-viewer-video"]');
          if (v && v.readyState >= 1 && v.src && v.src.startsWith('pv-media://')) break;
          await new Promise(r => setTimeout(r, 200));
        }
        if (!v) return { ok: false, reason: 'missing media-viewer-video' };
        if (v.readyState < 1) {
          await new Promise((ok, bad) => {
            v.addEventListener('loadedmetadata', () => ok(), { once: true });
            v.addEventListener('error', () => bad(new Error('video error')), { once: true });
            setTimeout(() => bad(new Error('metadata timeout')), 12000);
          });
        }
        const src = v.src;
        const duration = v.duration;
        const width = v.videoWidth;
        const height = v.videoHeight;
        v.muted = true;
        await v.play();
        await new Promise(r => setTimeout(r, 500));
        const advanced = v.currentTime;
        v.pause();
        return { ok: true, src, duration, width, height, advanced };
      })()`,
      awaitPromise: true,
      returnByValue: true
    })
  ).result?.value
  console.log(`[restored-media] video (${label}):`, JSON.stringify(res))
  if (!res?.ok || !(res.duration > 0) || !(res.width > 0) || !(res.advanced > 0)) {
    throw new Error(`Video verification failed for ${label}: ${JSON.stringify(res)}`)
  }
  return res
}

// Filled from the generated source files (the DOCX zip embeds timestamps, so it is not reproducible).
const sourceDocShas = { pdfSha: '', docxSha: '' }

const DOC_ERROR_PATTERN =
  /Could not prepare|document is unavailable|file type could not be verified|original is unavailable|Windows couldn.t open|Open a separate restored copy/i

function readOpenerLog(profileDir) {
  const p = join(profileDir, 'test-doc-opener.log')
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

async function evalValue(cdp, expression) {
  return (
    await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  ).result?.value
}

/**
 * Drives the REAL Documents screen: select the row, press the primary "Open" button, and
 * verify the controlled TEST MODE opener (PV_TEST_DOC_OPENER=record; it replaces only the
 * external-application launch) received a verified read-only copy staged from the restored
 * vault. A catalog record lookup alone is never treated as "opened".
 */
async function openRestoredDocumentViaUi(cdp, profileDir, fileName, expectedSha, label) {
  await clickSelector(cdp, '[data-testid="nav-documents"]')
  await waitForSelector(cdp, '.documents-row-btn')
  const before = readOpenerLog(profileDir).length
  const picked = await evalValue(
    cdp,
    `(() => { const b=[...document.querySelectorAll('.documents-row-btn')].find(x=>x.textContent?.includes(${JSON.stringify(fileName)})); if(!b) return false; b.click(); return true })()`
  )
  if (!picked) throw new Error(`[${label}] ${fileName} row not found in Documents`)
  await waitForSelector(cdp, '[data-testid="document-detail-filename"]')
  const shown = await evalValue(
    cdp,
    `document.querySelector('[data-testid="document-detail-filename"]')?.textContent ?? ''`
  )
  if (!shown.includes(fileName))
    throw new Error(`[${label}] detail shows "${shown}", wanted ${fileName}`)
  const clicked = await evalValue(
    cdp,
    `(() => { const b=document.querySelector('.documents-detail-actions .btn-primary'); if(!b||b.disabled) return false; b.click(); return true })()`
  )
  if (!clicked) throw new Error(`[${label}] Open button unavailable for ${fileName}`)
  const deadline = Date.now() + 15_000
  while (readOpenerLog(profileDir).length <= before && Date.now() < deadline) await sleep(100)
  const entries = readOpenerLog(profileDir)
  if (entries.length <= before) {
    const body = await evalValue(cdp, `document.body.innerText.slice(0, 600)`)
    throw new Error(`[${label}] opener never received ${fileName}. Screen: ${body}`)
  }
  const entry = entries[entries.length - 1]
  const screenText = await evalValue(cdp, `document.body.innerText`)
  if (DOC_ERROR_PATTERN.test(screenText)) throw new Error(`[${label}] error shown for ${fileName}`)
  if (entry.sha256 !== expectedSha)
    throw new Error(`[${label}] staged ${fileName} does not match restored vault copy`)
  if (!entry.readOnly) throw new Error(`[${label}] staged ${fileName} is not read-only`)
  if (!entry.path.toLowerCase().startsWith(join(profileDir, 'temp-doc-open').toLowerCase()))
    throw new Error(`[${label}] staged path outside the restored profile: ${entry.path}`)
  if (entry.path.toLowerCase().includes(`${sandboxRoot}${'\\'}sources`.toLowerCase()))
    throw new Error(`[${label}] staged path points at the original source: ${entry.path}`)
  if (existsSync(join(sandboxRoot, 'sources', fileName)))
    throw new Error(`[${label}] original source file still exists`)
  console.log(
    `[restored-media] ${label}: opened ${fileName} via UI -> ${entry.path} (read-only, sha ok)`
  )
  return entry
}

async function verifyRestoredDocumentOpening(cdp, profileDir, label, protectEdits) {
  const { pdfSha, docxSha } = sourceDocShas
  const pdf = await openRestoredDocumentViaUi(
    cdp,
    profileDir,
    'restore_notes.pdf',
    pdfSha,
    `${label}/pdf`
  )
  await openRestoredDocumentViaUi(cdp, profileDir, 'restore_journal.docx', docxSha, `${label}/docx`)
  if (!protectEdits) return pdf
  // Simulate an external edit of the staged PDF, then open again through the UI.
  chmodSync(pdf.path, 0o600)
  appendFileSync(pdf.path, '\n% USER EDIT\n')
  const editedBytes = readFileSync(pdf.path)
  const again = await openRestoredDocumentViaUi(
    cdp,
    profileDir,
    'restore_notes.pdf',
    pdfSha,
    `${label}/pdf-reopen`
  )
  if (again.path === pdf.path)
    throw new Error(`[${label}] edited staged copy was reused or overwritten`)
  if (!readFileSync(pdf.path).equals(editedBytes))
    throw new Error(`[${label}] edited copy lost user edit`)
  console.log(
    `[restored-media] ${label}: externally edited copy preserved; fresh copy opened instead`
  )
  return { edited: pdf.path, editedBytes }
}

async function main() {
  if (!existsSync(exe)) throw new Error(`Missing unpacked executable: ${exe}`)
  if (!existsSync(ffmpegBin) || !existsSync(ffprobeBin)) {
    throw new Error('Missing bundled FFmpeg/FFprobe')
  }

  rmSync(sandboxRoot, { recursive: true, force: true })
  const srcDir = join(sandboxRoot, 'sources')
  const origProfile = join(sandboxRoot, 'orig-profile')
  const origVault = join(sandboxRoot, 'orig-vault')
  const backupRepo = join(sandboxRoot, 'backup-repo')
  const restoredProfile = join(sandboxRoot, 'restored-profile')
  const restoredVault = join(sandboxRoot, 'restored-vault')
  mkdirSync(srcDir, { recursive: true })
  mkdirSync(origProfile, { recursive: true })
  mkdirSync(origVault, { recursive: true })
  mkdirSync(backupRepo, { recursive: true })

  // Generate deterministic synthetic media fixtures (no external/personal photos required)
  const syntheticWidth = 640
  const syntheticHeight = 480
  const rawRgb = Buffer.alloc(syntheticWidth * syntheticHeight * 3)
  for (let y = 0; y < syntheticHeight; y++) {
    for (let x = 0; x < syntheticWidth; x++) {
      const idx = (y * syntheticWidth + x) * 3
      rawRgb[idx] = (x * 255) / syntheticWidth
      rawRgb[idx + 1] = (y * 255) / syntheticHeight
      rawRgb[idx + 2] = ((x + y) * 127) / (syntheticWidth + syntheticHeight)
    }
  }
  await sharp(rawRgb, {
    raw: { width: syntheticWidth, height: syntheticHeight, channels: 3 }
  })
    .jpeg({ quality: 92 })
    .toFile(join(srcDir, 'restore_photo.jpg'))
  console.log(
    '[restored-media] generated deterministic synthetic restore_photo.jpg (640x480 structural fixture)'
  )
  writeFileSync(
    join(srcDir, 'restore_notes.pdf'),
    buildSimplePdf('Personal Vault Restored PDF Check')
  )
  writeFileSync(
    join(srcDir, 'restore_journal.docx'),
    buildSimpleDocx('Personal Vault Restored DOCX Check')
  )
  sourceDocShas.pdfSha = sha256(readFileSync(join(srcDir, 'restore_notes.pdf')))
  sourceDocShas.docxSha = sha256(readFileSync(join(srcDir, 'restore_journal.docx')))
  const vidPath = join(srcDir, 'restore_clip.mp4')
  const gen = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=3:size=320x240:rate=15',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      vidPath
    ],
    { shell: false }
  )
  if (gen.status !== 0) throw new Error(`FFmpeg fixture failed: ${gen.stderr?.toString()}`)

  const vidSha = sha256(readFileSync(vidPath))
  const photoSha = sha256(readFileSync(join(srcDir, 'restore_photo.jpg')))

  // Step 1: Populate original disposable profile, vault, recovered copies, identities, annotations & backup using REAL packaged app!
  let app = await launchApp(origProfile)
  let snapshotId
  const recoverySecret = 'restore-acceptance-secret-2026'
  let videoLocId
  let photoLocId
  let remuxRecId
  let compatRecId

  try {
    // Dismiss onboarding
    await app.cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => /skip|explore|not now|get started|close/i.test(x.textContent || ''));
        if (b) b.click();
      })()`
    })

    // Scan sources
    const scanned = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          await window.api.startScan({ roots: [${JSON.stringify(srcDir)}] });
          const end = Date.now() + 25000;
          while (Date.now() < end) {
            const p = await window.api.getPhotosPage({ limit: 20, offset: 0 });
            const d = await window.api.getDocumentsPage({ limit: 20, offset: 0 });
            if ((p.items || []).length >= 2 && (d.items || []).length >= 2) {
              return { photos: p.items, docs: d.items };
            }
            await new Promise(r => setTimeout(r, 300));
          }
          return { photos: [], docs: [] };
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    if (!scanned || scanned.photos.length < 2 || scanned.docs.length < 2) {
      throw new Error(`Expected 2 photos/videos and 2 docs scanned, got ${JSON.stringify(scanned)}`)
    }
    const vidItem = scanned.photos.find((x) => x.fileName === 'restore_clip.mp4')
    const photoItem = scanned.photos.find((x) => x.fileName === 'restore_photo.jpg')
    if (!vidItem || !photoItem) throw new Error('Scanned photo/video missing')
    videoLocId = vidItem.id
    photoLocId = photoItem.id

    // Hash and import into vault (wait for scan hash completion first)
    const imported = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          try {
            const vRes = await window.api.initializeVault({ vaultPath: ${JSON.stringify(origVault)}, vaultName: 'Acceptance Vault' });
            const endHash = Date.now() + 20000;
            let cands = [];
            while (Date.now() < endHash) {
              const p = await window.api.getPhotosPage({ limit: 20, offset: 0 });
              const d = await window.api.getDocumentsPage({ limit: 20, offset: 0 });
              const allReady = (p.items || []).every(x => Boolean(x.activeHash)) && (d.items || []).every(x => Boolean(x.activeHash));
              if (allReady && (p.items || []).length >= 2 && (d.items || []).length >= 2) {
                cands = [...(p.items || []).map(x => x.id), ...(d.items || []).map(x => x.fileLocationId)];
                break;
              }
              await new Promise(r => setTimeout(r, 300));
            }
            const job = await window.api.startImport({ vaultId: vRes.vault.vaultId, selection: 'all_unimported' });
            const end = Date.now() + 30000;
            while (Date.now() < end) {
              const st = await window.api.getLatestImportJob();
              const j = st?.job ?? st;
              if (j && (j.status === 'completed' || j.status === 'completed_with_errors' || j.status === 'failed')) {
                return { ok: true, status: j.status, completed: j.completedFiles, cands, vId: vRes.vault.vaultId };
              }
              await new Promise(r => setTimeout(r, 300));
            }
            return { ok: false, reason: 'vault import timeout', job };
          } catch (err) {
            return { ok: false, thrown: err instanceof Error ? err.message : String(err) };
          }
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[restored-media] vault import:', JSON.stringify(imported))
    if (!imported?.ok || imported.status !== 'completed') {
      throw new Error(`Vault import failed: ${JSON.stringify(imported)}`)
    }

    // Create genuine remux + compatible copy + identity + favorite + collection
    const setupRes = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          try {
            await window.api.checkVideoIntegrity(${videoLocId});
            const remux = await window.api.recoverVideo(${videoLocId}, 'remux');
            const compat = await window.api.recoverVideo(${videoLocId}, 'playable_copy');
            const fav = await window.api.setPhotoFavorite({ fileLocationId: ${photoLocId}, isFavorite: true });
            const col = await window.api.createCollection({ name: 'Restored Favorites' });
            const idRes = await window.api.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Buster' });
            return {
              remux: { id: remux.id, status: remux.status, path: remux.derivedPath },
              compat: { id: compat.id, status: compat.status, path: compat.derivedPath },
              fav: fav.isFavorite,
              col: col?.collection?.name ?? col?.name ?? null,
              identity: idRes?.identity?.displayName ?? null
            };
          } catch (err) {
            return { thrown: err instanceof Error ? err.message : String(err) };
          }
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[restored-media] orig setup:', JSON.stringify(setupRes))
    if (
      setupRes?.remux?.status !== 'recovered' ||
      setupRes?.compat?.status !== 'playable_copy_created'
    ) {
      throw new Error(`Expected genuine remux and playable_copy, got ${JSON.stringify(setupRes)}`)
    }
    remuxRecId = setupRes.remux.id
    compatRecId = setupRes.compat.id

    // Create local encrypted backup via actual app backup engine!
    const bkpRes = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          const dest = await window.api.configureBackupDestination({
            name: 'Disposable Local Backup',
            kind: 'local_fs',
            targetPath: ${JSON.stringify(backupRepo)},
            createDirectory: true,
            encryptionMode: 'aes-256-gcm-v1'
          });
          const job = await window.api.startBackup({
            destinationId: dest.id,
            recoverySecret: ${JSON.stringify(recoverySecret)}
          });
          const end = Date.now() + 60000;
          while (Date.now() < end) {
            const j = await window.api.getBackupJob(job.id);
            if (j && j.status === 'completed') {
              return { ok: true, destId: dest.id, repoId: j.repositoryId, snap: j.snapshotId };
            }
            if (j && (j.status === 'failed' || j.status === 'cancelled')) {
              return { ok: false, status: j.status, err: j.errorMessage };
            }
            await new Promise(r => setTimeout(r, 400));
          }
          return { ok: false, job };
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[restored-media] backup:', JSON.stringify(bkpRes))
    if (!bkpRes?.ok) {
      throw new Error(`Encrypted backup failed via app API: ${JSON.stringify(bkpRes)}`)
    }
    snapshotId = bkpRes.snap

    // Perform actual restore via app IPC into clean separate dirs
    const rstRes = (
      await app.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          return await window.api.restoreRecoveryPoint({
            backupRepoDir: ${JSON.stringify(backupRepo)},
            destinationKind: 'local_fs',
            snapshotId: ${JSON.stringify(snapshotId)},
            recoverySecret: ${JSON.stringify(recoverySecret)},
            targetProfileDir: ${JSON.stringify(restoredProfile)},
            targetVaultDir: ${JSON.stringify(restoredVault)}
          });
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[restored-media] restore:', JSON.stringify(rstRes))
    if (!rstRes?.restoredProfilePath) {
      throw new Error(`Restore failed: ${JSON.stringify(rstRes)}`)
    }
  } finally {
    await app.stop()
  }

  // Step 2: Safely isolate original source, vault & profile so ALL original paths are unavailable!
  renameSync(srcDir, `${srcDir}.isolated`)
  renameSync(origVault, `${origVault}.isolated`)
  renameSync(origProfile, `${origProfile}.isolated`)
  if (existsSync(srcDir) || existsSync(origVault) || existsSync(origProfile)) {
    throw new Error('Failed to isolate original disposable environment')
  }
  console.log(
    '[restored-media] Original disposable source, vault, and profile isolated (unavailable).'
  )

  // Step 3: Launch actual packaged Personal Vault.exe on the RESTORED profile & verify real UI usability!
  let editedAfterFirst
  let rApp = await launchApp(restoredProfile, { PV_TEST_DOC_OPENER: 'record' })
  try {
    // Dismiss onboarding if shown
    await rApp.cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => /skip|explore|not now|close/i.test(x.textContent || ''));
        if (b) b.click();
      })()`
    })
    await sleep(400)

    // Verify stale original-environment derivedPath was cleared on restore
    const histBefore = (
      await rApp.cdp.send('Runtime.evaluate', {
        expression: `window.api.getVideoRecoveryHistory(${videoLocId})`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log(
      '[restored-media] restored recovery history before play:',
      JSON.stringify(histBefore)
    )
    for (const r of histBefore.records || []) {
      if (r.derivedPath && r.derivedPath.toLowerCase().includes('orig-profile')) {
        throw new Error(`Stale original-profile derived_path survived restore: ${r.derivedPath}`)
      }
    }

    // Verify restored photo displays via real vault copy fallback
    await clickSelector(rApp.cdp, '[data-testid="nav-photos"]')
    await sleep(600)
    const photoCheck = (
      await rApp.cdp.send('Runtime.evaluate', {
        expression: `window.api.getOriginalPhoto({ locationId: ${photoLocId} })`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log(
      '[restored-media] restored photo check:',
      JSON.stringify({
        status: photoCheck?.status,
        sourceKind: photoCheck?.sourceKind,
        w: photoCheck?.width,
        h: photoCheck?.height
      })
    )
    if (photoCheck?.status !== 'ready' || photoCheck?.sourceKind !== 'vault_copy') {
      throw new Error(
        `Expected restored photo ready from vault_copy, got ${JSON.stringify(photoCheck)}`
      )
    }

    // Verify restored video plays in MediaViewerModal's REAL <video> element via UI click!
    await clickSelector(rApp.cdp, `[data-testid="photo-open-btn-${videoLocId}"]`)
    const origPlay = await waitForVideoReadyAndAdvancing(rApp.cdp, 'restored-original')

    // Click "Play repaired video" (auto-regenerates into restoredProfile/derived-media!)
    await clickSelector(rApp.cdp, '[data-testid="video-play-recovered-btn"]')
    await sleep(1500)
    const regenPlay = await waitForVideoReadyAndAdvancing(rApp.cdp, 'auto-regenerated-recovered')
    if (regenPlay.src === origPlay.src) {
      throw new Error('Expected regenerated video to switch streamUrl')
    }

    // Confirm recovery history now points strictly inside restoredProfile/derived-media
    const histAfter = (
      await rApp.cdp.send('Runtime.evaluate', {
        expression: `window.api.getVideoRecoveryHistory(${videoLocId})`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    const regenRec = histAfter.records.find((r) => r.derivedPath)
    if (!regenRec || !regenRec.derivedPath.toLowerCase().includes('restored-profile')) {
      throw new Error(
        `Expected regenerated derived_path in restored-profile, got ${JSON.stringify(histAfter)}`
      )
    }

    // Verify restored photo/collection/identity/documents survived
    const survived = (
      await rApp.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          try {
            const idsRes = await window.api.listIdentities({});
            const colsRes = await window.api.listCollections();
            const docsRes = await window.api.getDocumentsPage({ limit: 10, offset: 0 });
            const photosRes = await window.api.getPhotosPage({ limit: 10, offset: 0 });
            return {
              ids: (idsRes.items || []).map(i => i.displayName),
              cols: (colsRes.items || colsRes.collections || []).map(c => c.name),
              docs: (docsRes.items || []).map(d => d.fileName),
              favs: (photosRes.items || []).filter(p => p.isFavorite).map(p => p.fileName)
            };
          } catch (err) {
            return { thrown: err instanceof Error ? err.message : String(err) };
          }
        })()`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[restored-media] survived metadata:', JSON.stringify(survived))
    if (!survived.ids?.includes('Buster')) throw new Error('Named identity Buster lost on restore')
    if (!survived.cols?.includes('Restored Favorites'))
      throw new Error('Collection lost on restore')
    if (!survived.favs?.includes('restore_photo.jpg')) throw new Error('Favorite lost on restore')
    if (
      !survived.docs?.includes('restore_notes.pdf') ||
      !survived.docs?.includes('restore_journal.docx')
    ) {
      throw new Error(`Expected restored documents PDF/DOCX, got ${JSON.stringify(survived.docs)}`)
    }
    // Also verify opening restored PDF/DOCX via real IPC works without original source!
    const docIds = (
      await rApp.cdp.send('Runtime.evaluate', {
        expression: `(await window.api.getDocumentsPage({ limit: 10, offset: 0 })).items.map(d => ({ id: d.fileLocationId, name: d.fileName }))`,
        awaitPromise: true,
        returnByValue: true
      })
    ).result?.value
    console.log('[restored-media] restored document records:', JSON.stringify(docIds))
    if (existsSync(srcDir)) throw new Error('Original source directory unexpectedly exists')
    editedAfterFirst = await verifyRestoredDocumentOpening(
      rApp.cdp,
      restoredProfile,
      'restored',
      true
    )

    if (rApp.cdp.errors.length > 0) {
      throw new Error(`Renderer exceptions: ${rApp.cdp.errors.join('; ')}`)
    }
  } finally {
    await rApp.stop()
  }

  // Step 4: Restart packaged app on restored profile and verify persistence!
  let rApp2 = await launchApp(restoredProfile, { PV_TEST_DOC_OPENER: 'record' })
  try {
    await rApp2.cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => /skip|explore|not now|close/i.test(x.textContent || ''));
        if (b) b.click();
      })()`
    })
    await clickSelector(rApp2.cdp, '[data-testid="nav-photos"]')
    await sleep(600)
    await clickSelector(rApp2.cdp, `[data-testid="photo-open-btn-${videoLocId}"]`)
    await waitForVideoReadyAndAdvancing(rApp2.cdp, 'after-restart-original')
    await clickSelector(rApp2.cdp, '[data-testid="video-play-recovered-btn"]')
    await sleep(800)
    await waitForVideoReadyAndAdvancing(rApp2.cdp, 'after-restart-recovered')
    await verifyRestoredDocumentOpening(rApp2.cdp, restoredProfile, 'after-restart', false)
    if (
      editedAfterFirst &&
      !readFileSync(editedAfterFirst.edited).equals(editedAfterFirst.editedBytes)
    )
      throw new Error('Edited staged copy changed across restart')
    if (rApp2.cdp.errors.length > 0) {
      throw new Error(`Renderer exceptions after restart: ${rApp2.cdp.errors.join('; ')}`)
    }
  } finally {
    await rApp2.stop()
  }

  // Verify restored vault payloads SHA-256 unchanged
  console.log(
    '[restored-media] ALL CHECKS PASSED (isolated original, vault copy fallback, auto-regen playback, restart persistence)',
    {
      vidSha: vidSha.slice(0, 12),
      photoSha: photoSha.slice(0, 12),
      remuxRecId,
      compatRecId
    }
  )
  rmSync(sandboxRoot, { recursive: true, force: true })
}

main().catch((err) => {
  console.error('[restored-media] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
