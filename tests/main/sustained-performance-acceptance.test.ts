// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { BackupRestoreError, BackupSnapshotError } from '../../src/main/services/backup/errors'
import {
  cleanupInterruptedRestoreTarget,
  inspectRestoredProfileStatus,
  restoreRecoveryPointToIsolatedProfile
} from '../../src/main/services/backup/restore'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { DocumentVisualSearchCoordinator } from '../../src/main/services/documents/visual-search-coordinator'
import { PeopleRecognitionCoordinator } from '../../src/main/services/people/coordinator'
import { VaultImportCoordinator } from '../../src/main/services/vault/coordinator'
import {
  AutoVideoIndexScheduler,
  VideoFrameIdentityDetector,
  VideoRecoveryService,
  VideoVisualIndexService,
  probeVideoWithFfprobe
} from '../../src/main/services/video'
import { initializeVault } from '../../src/main/services/vault/identity'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const FFPROBE_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const FRESH_PEOPLE = join(process.cwd(), 'temp', 'fresh-verified-models', 'people-models', 'active')
const LEGACY_PEOPLE = join(process.cwd(), 'temp', 'people-models-eval')
const PEOPLE_ROOT = existsSync(join(FRESH_PEOPLE, 'dinov2_small', 'model.onnx'))
  ? FRESH_PEOPLE
  : LEGACY_PEOPLE
const SEMANTIC_MODELS_ROOT = join(process.cwd(), 'temp', 'fresh-verified-models', 'semantic-models')
const CLIP_DIR = existsSync(SEMANTIC_MODELS_ROOT)
  ? (readdirSync(SEMANTIC_MODELS_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => join(SEMANTIC_MODELS_ROOT, e.name))[0] ?? null)
  : null

const HAS_FFMPEG = existsSync(FFMPEG_BIN) && existsSync(FFPROBE_BIN)
const RUN_SUSTAINED = process.env.PV_RUN_SUSTAINED_PERF === '1' && HAS_FFMPEG

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx] ?? 0
}

function dirSizeBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) total += dirSizeBytes(full)
    else if (e.isFile()) total += statSync(full).size
  }
  return total
}

function sampleGpuUtil(): string | null {
  try {
    const r = spawnSync(
      'nvidia-smi',
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader'],
      { shell: false, timeout: 4000, encoding: 'utf8' }
    )
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim()
  } catch {
    // nvidia-smi unavailable
  }
  return null
}

function countFfmpegProcesses(): number {
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ffmpeg.exe', '/NH'], {
      shell: false,
      timeout: 4000,
      encoding: 'utf8'
    })
    return (r.stdout || '').split(/\r?\n/).filter((line) => /ffmpeg\.exe/i.test(line)).length
  } catch {
    return 0
  }
}

function buildValidDocx(jpgBuf: Buffer, text: string): Buffer {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
          '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
          '</Types>'
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
          '</Relationships>'
      ),
      'word/_rels/document.xml.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.jpeg"/>' +
          '</Relationships>'
      ),
      'word/document.xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          `<w:body><w:p><w:r><w:t>${esc}</w:t></w:r></w:p></w:body></w:document>`
      ),
      'word/media/image1.jpeg': new Uint8Array(jpgBuf)
    })
  )
}

function buildValidPdfWithImage(jpgBuf: Buffer, w: number, h: number, text: string): Buffer {
  const safe = text.replace(/[()\\]/g, '')
  const stream = `q 240 0 0 180 72 520 cm /Im1 Do Q\nBT /F1 12 Tf 72 490 Td (${safe}) Tj ET`
  const chunks: Buffer[] = []
  const offsets = [0]
  let pos = 0
  const push = (b: Buffer | string) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'utf8')
    chunks.push(buf)
    pos += buf.length
  }
  push('%PDF-1.4\n')
  const addObj = (idx: number, body: string) => {
    offsets[idx] = pos
    push(`${idx} 0 obj\n${body}\nendobj\n`)
  }
  addObj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  addObj(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> /Font << /F1 6 0 R >> >> >>'
  )
  addObj(4, `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
  offsets[5] = pos
  push(
    `5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpgBuf.length} >>\nstream\n`
  )
  push(jpgBuf)
  push('\nendstream\nendobj\n')
  addObj(6, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const xrefPos = pos
  push('xref\n0 7\n0000000000 65535 f \n')
  for (let i = 1; i <= 6; i++) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  push(`trailer << /Size 7 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

describe('Acceptance 5: Sustained Physical Media Performance & 5-Way Interruption Recovery', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it.skipIf(!RUN_SUSTAINED)(
    'processes 600 distinct JPEGs, 24 valid PDF/DOCX docs, 8 varied MP4s + 1 60s multi-scene MP4 with real ONNX/FFmpeg, measures throughput/latency/memory/CPU/GPU, and verifies interruption recovery across import, recognition, video, backup & restore',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'pv-sustained-perf-'))
      tempDirs.push(workDir)
      const mediaDir = join(workDir, 'media')
      const profileDir = join(workDir, 'profile')
      const vaultDir = join(workDir, 'vault')
      const backupDir = join(workDir, 'backup-repo')
      const restoreDir = join(workDir, 'restored')
      const thumbDir = join(workDir, 'thumbs')
      mkdirSync(mediaDir, { recursive: true })
      mkdirSync(profileDir, { recursive: true })
      mkdirSync(vaultDir, { recursive: true })
      mkdirSync(backupDir, { recursive: true })
      mkdirSync(restoreDir, { recursive: true })
      mkdirSync(thumbDir, { recursive: true })

      const evLoop = monitorEventLoopDelay({ resolution: 20 })
      evLoop.enable()
      const cpuStart = process.cpuUsage()
      const wallStart = performance.now()
      let peakRssBytes = process.memoryUsage().rss
      const rssTimer = setInterval(() => {
        const cur = process.memoryUsage().rss
        if (cur > peakRssBytes) peakRssBytes = cur
      }, 250)

      // 1. Generate 600 genuinely distinct physical JPEG images
      const IMAGE_COUNT = 600
      const uniqueShas = new Set<string>()
      const imagePaths: string[] = []
      const tGen0 = performance.now()
      const sampleImgBufs: Buffer[] = []
      for (let i = 0; i < IMAGE_COUNT; i++) {
        const r = (i * 37) % 256
        const g = (i * 73 + 60) % 256
        const b = (i * 113 + 120) % 256
        const w = 640 + (i % 3) * 64
        const h = 480 + (i % 2) * 64
        const svg = `<svg width="${w}" height="${h}"><rect width="100%" height="100%" fill="rgb(${r},${g},${b})"/><circle cx="${(i * 29) % w}" cy="${(i * 19) % h}" r="${40 + (i % 60)}" fill="rgb(${255 - r},${(g + 90) % 256},${255 - b})"/><text x="24" y="64" font-size="36" fill="white">PV-${i}</text></svg>`
        const buf = await sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer()
        const p = join(mediaDir, `img_${String(i).padStart(4, '0')}.jpg`)
        writeFileSync(p, buf)
        imagePaths.push(p)
        uniqueShas.add(sha256(buf))
        if (sampleImgBufs.length < 12) sampleImgBufs.push(buf)
      }

      // 2. Generate 24 valid documents (12 PDFs + 12 DOCX with embedded unique images)
      const docPaths: string[] = []
      for (let i = 0; i < 12; i++) {
        const imgBuf = await sharp(sampleImgBufs[i]!)
          .resize(320, 240)
          .jpeg({ quality: 80 })
          .toBuffer()
        const pdfP = join(mediaDir, `doc_pdf_${String(i).padStart(2, '0')}.pdf`)
        writeFileSync(pdfP, buildValidPdfWithImage(imgBuf, 320, 240, `Sustained PDF document ${i}`))
        docPaths.push(pdfP)
        uniqueShas.add(sha256(readFileSync(pdfP)))

        const docxP = join(mediaDir, `doc_word_${String(i).padStart(2, '0')}.docx`)
        writeFileSync(docxP, buildValidDocx(imgBuf, `Sustained DOCX document ${i}`))
        docPaths.push(docxP)
        uniqueShas.add(sha256(readFileSync(docxP)))
      }

      // 3. Generate 8 distinct MP4 videos of varied durations + 1 longer 60s multi-scene MP4
      const videoPaths: string[] = []
      const durations = [3, 5, 8, 10, 12, 15, 20, 25]
      const colors = ['red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'orange', 'purple']
      let totalVideoSec = 0
      for (let i = 0; i < durations.length; i++) {
        const dur = durations[i]!
        totalVideoSec += dur
        const out = join(mediaDir, `vid_${String(i).padStart(2, '0')}_${dur}s.mp4`)
        const r = spawnSync(
          FFMPEG_BIN,
          [
            '-y',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            `color=c=${colors[i]}:s=320x240:d=${dur}:r=10`,
            '-vf',
            `drawbox=x=${20 + i * 15}:y=40:w=80:h=80:color=white:t=fill`,
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-pix_fmt',
            'yuv420p',
            out
          ],
          { shell: false }
        )
        expect(r.status).toBe(0)
        videoPaths.push(out)
        uniqueShas.add(sha256(readFileSync(out)))
      }
      // 1 longer 60-second multi-scene recording (6 distinct 10s scenes)
      const longVideo = join(mediaDir, 'vid_08_multiscene_60s.mp4')
      const longGen = spawnSync(
        FFMPEG_BIN,
        [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=navy:s=320x240:d=10:r=8',
          '-f',
          'lavfi',
          '-i',
          'color=c=darkgreen:s=320x240:d=10:r=8',
          '-f',
          'lavfi',
          '-i',
          'color=c=maroon:s=320x240:d=10:r=8',
          '-f',
          'lavfi',
          '-i',
          'color=c=teal:s=320x240:d=10:r=8',
          '-f',
          'lavfi',
          '-i',
          'color=c=olive:s=320x240:d=10:r=8',
          '-f',
          'lavfi',
          '-i',
          'color=c=indigo:s=320x240:d=10:r=8',
          '-filter_complex',
          '[0:v][1:v][2:v][3:v][4:v][5:v]concat=n=6:v=1:a=0[out]',
          '-map',
          '[out]',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          longVideo
        ],
        { shell: false }
      )
      expect(longGen.status).toBe(0)
      totalVideoSec += 60
      videoPaths.push(longVideo)
      uniqueShas.add(sha256(readFileSync(longVideo)))
      const genMs = performance.now() - tGen0
      const totalFiles = imagePaths.length + docPaths.length + videoPaths.length
      expect(uniqueShas.size).toBe(totalFiles)

      // 4. Open catalog, discover/import all 633 unique physical files & measure import throughput
      const dbPath = join(profileDir, 'vault-catalog.db')
      const annotationsDir = join(profileDir, 'annotations')
      const journal = new AnnotationJournal({
        storageDir: annotationsDir,
        sourceRoots: () => [mediaDir],
        vaultPath: () => vaultDir
      })
      await journal.initialize()
      const catalog = CatalogDatabase.open({ catalogPath: dbPath, journal })
      const now = Date.UTC(2024, 10, 1)

      let thumbCount = 0
      let clipInferences = 0
      let peopleInferences = 0
      let docVisualEmbeddings: number
      let videoKeyframes: number
      let importMs: number
      let thumbMs: number
      let docIdxMs: number
      let vidIdxMs: number
      const idleLatencies: number[] = []
      const bgLatencies: number[] = []
      let videoCancelMs: number
      let importCancelMs: number
      let recognitionCancelMs: number
      let backupCancelMs: number
      let restoreCancelMs: number
      let analyzeCalls = 0
      let importCancelOk: boolean
      let recognitionCancelOk: boolean
      let backupCancelOk: boolean
      let restoreCancelOk: boolean

      try {
        const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Sustained Perf Vault' })
        catalog.registerVault({
          vaultId: identity.vaultId,
          vaultPath: vaultDir,
          name: identity.vaultName,
          createdAtMs: identity.createdAtMs
        })

        // Import & hash all 633 physical files
        const tImp0 = performance.now()
        let totalBytesImported = 0
        const allItems = [
          ...imagePaths.map((p) => ({ p, cat: 'photo' as const, kind: 'photo' as const })),
          ...docPaths.map((p) => ({ p, cat: 'document' as const, kind: 'document' as const })),
          ...videoPaths.map((p) => ({ p, cat: 'photo' as const, kind: 'video' as const }))
        ]
        const batch = allItems.map((it) => {
          const st = statSync(it.p)
          const name = it.p.split(/[\\/]/).pop()!
          const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
          totalBytesImported += st.size
          return {
            originalPath: it.p,
            fileName: name,
            extension: ext,
            category: it.cat,
            byteSize: st.size,
            birthtimeMs: now,
            mtimeMs: Math.round(st.mtimeMs),
            discoveredAtMs: now
          }
        })
        catalog.persistDiscoveryBatch(mediaDir, batch)
        const locs = catalog.queryFileLocations({ limit: 1000 }).items
        const hashEntries = locs.map((loc) => {
          const buf = readFileSync(loc.originalPath)
          return {
            originalPath: loc.originalPath,
            sha256: sha256(buf),
            observedByteSize: buf.length,
            observedMtimeMs: loc.filesystemMtimeMs,
            hashedAtMs: now
          }
        })
        catalog.recordHashObservationsBatch(hashEntries)
        const db = catalog.getRawDb()
        const updKind = db.prepare(
          `UPDATE file_locations SET media_kind = 'video' WHERE extension = '.mp4'`
        )
        updKind.run()
        importMs = performance.now() - tImp0

        // Thumbnail generation on all 600 distinct JPEGs
        const tThumb0 = performance.now()
        for (let i = 0; i < imagePaths.length; i++) {
          const out = join(thumbDir, `t_${i}.webp`)
          await sharp(imagePaths[i]!)
            .resize(256, 256, { fit: 'inside' })
            .webp({ quality: 75 })
            .toBuffer()
            .then((b) => writeFileSync(out, b))
          thumbCount += 1
        }
        thumbMs = performance.now() - tThumb0

        // Real Document Visual Indexing on all 24 valid PDFs + DOCX files (using real CLIP if available)
        const docCoord = new DocumentVisualSearchCoordinator({
          catalog,
          getModelInstallDir: () => CLIP_DIR,
          embedImage: CLIP_DIR
            ? undefined
            : async () => normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512)
        })
        const tDoc0 = performance.now()
        const docRes = await docCoord.indexPendingDocuments({ limit: 30 })
        docIdxMs = performance.now() - tDoc0
        docVisualEmbeddings = docRes.embeddingsStored
        if (CLIP_DIR) clipInferences += docRes.embeddingsStored
        await docCoord.dispose()

        // Real People & Pets ONNX inference sample on real videos/frames via VideoFrameIdentityDetector
        const hasPeopleModels = existsSync(join(PEOPLE_ROOT, 'dinov2_small', 'model.onnx'))
        const detector = hasPeopleModels
          ? new VideoFrameIdentityDetector({
              modelManager: {
                getStatus: () => ({
                  state: 'ready',
                  humanReady: true,
                  petReady: true,
                  totalBytes: 0,
                  downloadedBytes: 0,
                  installDir: PEOPLE_ROOT,
                  executionProvider: 'cpu',
                  activeProviderDescription: 'CPU (sustained perf)',
                  error: null,
                  details: {
                    humanModelLabel: 'YuNet + SFace',
                    petModelLabel: 'RT-DETR + DINOv2',
                    experimentalPetNote: 'Perf test'
                  }
                }),
                getResolvedArtifactPaths: () => ({
                  yunetPath: join(PEOPLE_ROOT, 'yunet', 'face_detection_yunet_2023mar.onnx'),
                  sfacePath: join(PEOPLE_ROOT, 'sface', 'face_recognition_sface_2021dec.onnx'),
                  rtdetrPath: join(PEOPLE_ROOT, 'rtdetr_r50vd', 'model_quantized.onnx'),
                  dinov2Path: join(PEOPLE_ROOT, 'dinov2_small', 'model.onnx')
                }),
                getExecutionProviderPreference: () => 'cpu',
                hasOptedIn: () => true,
                markOptedIn: () => {},
                onStatus: () => () => {}
              }
            })
          : null

        const vidSvc = new VideoVisualIndexService({
          catalog,
          userDataDir: profileDir,
          isPackaged: false,
          getModelInstallDir: () => CLIP_DIR,
          embedImage: CLIP_DIR
            ? undefined
            : async () => normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512),
          getIdentityModalityAvailability: detector
            ? () => detector.getModalityAvailability()
            : undefined,
          detectFrameIdentitiesDetailed: detector
            ? async (bytes, ts, opts) => {
                peopleInferences += 1
                return detector.detectDetailed(bytes, ts, opts)
              }
            : undefined
        })

        // Originals must be byte-identical after every interruption below.
        const originalHashes = new Map<string, string>()
        for (const f of readdirSync(mediaDir)) {
          originalHashes.set(f, sha256(readFileSync(join(mediaDir, f))))
        }
        const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

        // Controlled INTERRUPTION during Vault Import: wait until copying is verifiably underway,
        // cancel, assert a real partial result, then resume to full completion with zero duplicates.
        const vaultCoord = new VaultImportCoordinator({ catalog })
        const sampleImportIds = locs.slice(0, 300).map((l) => l.id)
        const impStart = await vaultCoord.startImport({
          vaultId: identity.vaultId,
          fileLocationIds: sampleImportIds
        })
        const impUnderway = Date.now() + 20_000
        while (Date.now() < impUnderway) {
          const j = catalog.getVaultImportJob(impStart.id)
          if (j && j.copiedFiles > 0) break
          await sleep(2)
        }
        const importAtCancelRequest = catalog.getVaultImportJob(impStart.id)!
        expect(importAtCancelRequest.status).toBe('running')
        expect(importAtCancelRequest.copiedFiles).toBeGreaterThan(0)
        const tImpCancel0 = performance.now()
        const impCancelled = await vaultCoord.cancelImport(impStart.id)
        importCancelMs = performance.now() - tImpCancel0
        expect(impCancelled?.status).toBe('cancelled')
        expect(importCancelMs).toBeLessThan(10_000)
        const afterCancelCopies = catalog.getVaultCopiesForVault(identity.vaultId).length
        expect(afterCancelCopies).toBeGreaterThan(0)
        expect(afterCancelCopies).toBeLessThan(sampleImportIds.length)
        const alreadyCopiedShas = new Set(
          catalog.getVaultCopiesForVault(identity.vaultId).map((c) => c.sha256.toLowerCase())
        )
        const remainingIds = locs
          .slice(0, 300)
          .filter((l) => !l.activeHash || !alreadyCopiedShas.has(l.activeHash.toLowerCase()))
          .map((l) => l.id)
        if (remainingIds.length > 0) {
          const resumeImp = await vaultCoord.startImport({
            vaultId: identity.vaultId,
            fileLocationIds: remainingIds
          })
          const impDeadline = Date.now() + 30_000
          while (Date.now() < impDeadline) {
            const st = catalog.getVaultImportJob(resumeImp.id)
            if (st && (st.status === 'completed' || st.status === 'failed')) break
            await new Promise((r) => setTimeout(r, 100))
          }
        }
        const finalCopyRows = catalog.getVaultCopiesForVault(identity.vaultId)
        const finalCopies = finalCopyRows.length
        expect(finalCopies).toBe(sampleImportIds.length)
        expect(new Set(finalCopyRows.map((c) => c.sha256.toLowerCase())).size).toBe(
          sampleImportIds.length
        )
        importCancelOk = afterCancelCopies < finalCopies
        expect(importCancelOk).toBe(true)
        await vaultCoord.shutdown()

        // Controlled INTERRUPTION during People & Pets Recognition (cancel mid-run, verify not stuck running, then complete cleanly)
        const recogCoord = new PeopleRecognitionCoordinator({
          catalog,
          modelManager: {
            getStatus: () => ({
              state: 'ready',
              humanReady: true,
              petReady: true,
              totalBytes: 0,
              downloadedBytes: 0,
              installDir: PEOPLE_ROOT,
              executionProvider: 'cpu',
              activeProviderDescription: 'CPU (sustained perf)',
              error: null,
              details: {
                humanModelLabel: 'YuNet + SFace',
                petModelLabel: 'RT-DETR + DINOv2',
                experimentalPetNote: 'Perf test'
              }
            }),
            getResolvedArtifactPaths: () => ({
              yunetPath: join(PEOPLE_ROOT, 'yunet', 'face_detection_yunet_2023mar.onnx'),
              sfacePath: join(PEOPLE_ROOT, 'sface', 'face_recognition_sface_2021dec.onnx'),
              rtdetrPath: join(PEOPLE_ROOT, 'rtdetr_r50vd', 'model_quantized.onnx'),
              dinov2Path: join(PEOPLE_ROOT, 'dinov2_small', 'model.onnx')
            }),
            getExecutionProviderPreference: () => 'cpu',
            hasOptedIn: () => true,
            markOptedIn: () => {},
            onStatus: () => () => {}
          },
          analyzeImage: async () => {
            analyzeCalls += 1
            await new Promise((r) => setTimeout(r, 15))
            return {
              status: 'ok' as const,
              executionProviderUsed: 'cpu',
              subjects: []
            }
          }
        })
        const recogStart = await recogCoord.start({ scopeMode: 'all' })
        const recogUnderway = Date.now() + 20_000
        while (Date.now() < recogUnderway && analyzeCalls < 3) await sleep(5)
        const recogAtRequest = recogCoord.getProgress()
        expect(analyzeCalls).toBeGreaterThanOrEqual(3)
        expect(recogAtRequest.status).toBe('running')
        expect(recogAtRequest.processedPhotos).toBeLessThan(recogAtRequest.totalPhotos)
        const tRecCancel0 = performance.now()
        const recogCancelled = await recogCoord.cancel()
        recognitionCancelMs = performance.now() - tRecCancel0
        const callsAtCancelReturn = analyzeCalls
        await sleep(150)
        expect(analyzeCalls).toBe(callsAtCancelReturn)
        expect(recognitionCancelMs).toBeLessThan(10_000)
        console.log(
          '[sustained-perf] recog cancel check:',
          JSON.stringify({
            start: recogStart.status,
            afterCancel: recogCancelled.status,
            processed: recogCancelled.processedPhotos,
            total: recogCancelled.totalPhotos
          })
        )
        expect(recogCancelled.status).toBe('cancelled')
        expect(recogCancelled.processedPhotos).toBeGreaterThan(0)
        expect(recogCancelled.processedPhotos).toBeLessThan(recogCancelled.totalPhotos)
        recognitionCancelOk = true
        // Also assert zero stuck running jobs in SQLite
        const stuckPeopleJobs = (
          catalog
            .getRawDb()
            .prepare(`SELECT COUNT(*) AS c FROM identity_index_jobs WHERE status = 'running'`)
            .get() as { c: number }
        ).c
        expect(stuckPeopleJobs).toBe(0)
        expect(recognitionCancelOk).toBe(true)

        // Restart: an incremental run must reach completion and cover every eligible photo.
        const recogResume = await recogCoord.start({ scopeMode: 'incremental' })
        expect(recogResume.status).toBe('running')
        const resumeDeadline = Date.now() + 120_000
        let resumed = recogCoord.getProgress()
        while (Date.now() < resumeDeadline && resumed.status === 'running') {
          await sleep(100)
          resumed = recogCoord.getProgress()
        }
        expect(resumed.status).toBe('completed')
        expect(resumed.processedPhotos).toBe(resumed.totalPhotos)
        await recogCoord.shutdown()

        // Controlled INTERRUPTION during Video processing (abort after first frame/batch)
        const vidAc = new AbortController()
        const scheduler = new AutoVideoIndexScheduler({
          videoVisualIndexService: vidSvc,
          batchSize: 2,
          idleIntervalMs: 50
        })
        let videoPassSettled = false
        const partialPass = vidSvc
          .indexPendingVideos({
            limit: 20,
            maxFramesPerVideo: 4,
            signal: vidAc.signal
          })
          .finally(() => {
            videoPassSettled = true
          })
        await sleep(250)
        // Work must still be underway at the moment cancellation is requested.
        expect(videoPassSettled).toBe(false)
        const tCancel0 = performance.now()
        vidAc.abort()
        const partialVideo = await partialPass
        videoCancelMs = performance.now() - tCancel0
        scheduler.shutdown()
        expect(videoCancelMs).toBeLessThan(15_000)
        expect(partialVideo.indexedVideos).toBeLessThan(videoPaths.length)
        expect(countFfmpegProcesses()).toBe(0)

        // Idle search latency p50/p95
        for (let i = 0; i < 20; i++) {
          const t0 = performance.now()
          await vidSvc.searchVideos('Videos from 2024')
          idleLatencies.push(performance.now() - t0)
        }
        idleLatencies.sort((a, b) => a - b)

        // Full sustained video indexing (all 9 videos incl. 60s multi-scene) + concurrent search latency
        const tVid0 = performance.now()
        const vidPass = vidSvc.indexPendingVideos({ limit: 20, maxFramesPerVideo: 6 })
        for (let i = 0; i < 15; i++) {
          const t0 = performance.now()
          await vidSvc.searchVideos('Videos from 2024')
          bgLatencies.push(performance.now() - t0)
        }
        bgLatencies.sort((a, b) => a - b)
        const vidRes = await vidPass
        vidIdxMs = performance.now() - tVid0
        videoKeyframes = vidRes.coverage.totalKeyframes
        if (CLIP_DIR) clipInferences += vidRes.keyframesStored

        // Exercise controlled video recovery & probe of the 60s recording
        const longProbe = await probeVideoWithFfprobe(longVideo, FFPROBE_BIN)
        expect(longProbe?.hasVideoStream).toBe(true)
        const longLoc = locs.find((l) => l.fileName === 'vid_08_multiscene_60s.mp4')!
        const recSvc = new VideoRecoveryService({
          catalog,
          userDataDir: profileDir,
          isPackaged: false
        })
        const rec = await recSvc.recoverVideo(longLoc.id, 'remux', 'perf-rec-1')
        expect(rec.status).toBe('recovered')

        // Controlled INTERRUPTION during Backup
        const bkpAc = new AbortController()
        const bkpSnap = '2026-12-22T09-00-00Z_perf1'
        const bkpSecret = 'sustained-perf-bkp-key'
        let bkpChunks = 0
        let bkpAbortAt = 0
        const bkpRun = runLocalBackup({
          jobId: 'perf-bkp-cancel',
          snapshotId: bkpSnap,
          backupRepoDir: backupDir,
          catalogPath: dbPath,
          annotationsDir,
          userDataDir: profileDir,
          sourceRoots: [mediaDir],
          vaultRoots: [vaultDir],
          appVersion: '0.1.0-test',
          recoverySecret: bkpSecret,
          encryptionMode: 'aes-256-gcm-v1',
          signal: bkpAc.signal,
          onChunkVerified: () => {
            bkpChunks += 1
            if (bkpChunks === 3 && !bkpAc.signal.aborted) {
              bkpAbortAt = performance.now()
              bkpAc.abort()
            }
          }
        })
        let bkpError: unknown = null
        try {
          await bkpRun
        } catch (err) {
          bkpError = err
        }
        backupCancelMs = performance.now() - bkpAbortAt
        // Transfer was underway (chunks already written) and stopped with the dedicated error.
        expect(bkpAbortAt).toBeGreaterThan(0)
        expect(bkpError).toBeInstanceOf(BackupSnapshotError)
        expect((bkpError as BackupSnapshotError).code).toBe('backup_cancelled')
        expect(backupCancelMs).toBeLessThan(15_000)
        backupCancelOk = true

        // Retry backup cleanly
        const bkpOkSnap = '2026-12-22T09-01-00Z_perf2'
        await runLocalBackup({
          jobId: 'perf-bkp-ok',
          snapshotId: bkpOkSnap,
          backupRepoDir: backupDir,
          catalogPath: dbPath,
          annotationsDir,
          userDataDir: profileDir,
          sourceRoots: [mediaDir],
          vaultRoots: [vaultDir],
          appVersion: '0.1.0-test',
          recoverySecret: bkpSecret,
          encryptionMode: 'aes-256-gcm-v1'
        })

        // Controlled INTERRUPTION during Restore + cleanup + clean retry
        const rstProfile = join(restoreDir, 'profile')
        const rstVault = join(restoreDir, 'vault')
        const rstAc = new AbortController()
        let rstAbortAt = 0
        let rstError: unknown = null
        try {
          await restoreRecoveryPointToIsolatedProfile({
            restoreJobId: 'perf-rst-cancel',
            backupRepoDir: backupDir,
            snapshotId: bkpOkSnap,
            recoverySecret: bkpSecret,
            targetProfileDir: rstProfile,
            targetVaultDir: rstVault,
            signal: rstAc.signal,
            hooks: {
              onAfterProfilePublish: () => {
                rstAbortAt = performance.now()
                rstAc.abort()
              }
            }
          })
        } catch (err) {
          rstError = err
        }
        restoreCancelMs = performance.now() - rstAbortAt
        expect(rstAbortAt).toBeGreaterThan(0)
        expect(rstError).toBeInstanceOf(BackupRestoreError)
        expect((rstError as BackupRestoreError).code).toBe('restore_cancelled')
        expect(restoreCancelMs).toBeLessThan(15_000)
        restoreCancelOk = true
        const insp = inspectRestoredProfileStatus(rstProfile, rstVault)
        expect(insp.status).toBe('interrupted')
        cleanupInterruptedRestoreTarget({ targetProfileDir: rstProfile, targetVaultDir: rstVault })
        await restoreRecoveryPointToIsolatedProfile({
          restoreJobId: 'perf-rst-ok',
          backupRepoDir: backupDir,
          snapshotId: bkpOkSnap,
          recoverySecret: bkpSecret,
          targetProfileDir: rstProfile,
          targetVaultDir: rstVault
        })
        expect(inspectRestoredProfileStatus(rstProfile, rstVault).status).toBe('complete')

        // Originals are untouched by every interrupted and resumed operation.
        for (const [f, h] of originalHashes) {
          expect(sha256(readFileSync(join(mediaDir, f)))).toBe(h)
        }
        expect(readdirSync(mediaDir).length).toBe(originalHashes.size)

        await detector?.dispose()
        void totalBytesImported
      } finally {
        catalog.close()
      }

      // Measure restart recovery latency
      const tRst0 = performance.now()
      const reopened = CatalogDatabase.open({ catalogPath: dbPath })
      const reopenedCount = reopened.countFileLocations()
      reopened.close()
      const restartMs = performance.now() - tRst0
      expect(reopenedCount).toBe(totalFiles)

      clearInterval(rssTimer)
      evLoop.disable()
      const cpuDelta = process.cpuUsage(cpuStart)
      const wallMs = performance.now() - wallStart
      const cpuPct = ((cpuDelta.user + cpuDelta.system) / 1000 / wallMs) * 100
      const gpuInfo = sampleGpuUtil()
      const dbMB = statSync(dbPath).size / (1024 * 1024)
      const thumbMB = dirSizeBytes(thumbDir) / (1024 * 1024)
      const mediaMB = dirSizeBytes(mediaDir) / (1024 * 1024)

      const metrics = {
        measured: true,
        physicalFilesProcessed: totalFiles,
        uniqueFilesProcessed: uniqueShas.size,
        images: IMAGE_COUNT,
        documents: docPaths.length,
        videos: videoPaths.length,
        totalVideoSec,
        fixtureGenMs: Number(genMs.toFixed(1)),
        mediaDiskMB: Number(mediaMB.toFixed(2)),
        importThroughputFilesPerSec: Number(((totalFiles / importMs) * 1000).toFixed(1)),
        thumbnailThroughputFilesPerSec: Number(((thumbCount / thumbMs) * 1000).toFixed(1)),
        docIndexingDocsPerSec: Number(
          ((docPaths.length / Math.max(1, docIdxMs)) * 1000).toFixed(2)
        ),
        videoIndexingVideosPerMin: Number(
          ((videoPaths.length / Math.max(1, vidIdxMs)) * 60_000).toFixed(2)
        ),
        videoKeyframesStored: videoKeyframes,
        docVisualEmbeddingsStored: docVisualEmbeddings,
        actualInferences: { clip: clipInferences, peoplePetsFrames: peopleInferences },
        idleSearchP50Ms: Number(percentile(idleLatencies, 50).toFixed(2)),
        idleSearchP95Ms: Number(percentile(idleLatencies, 95).toFixed(2)),
        bgSearchP50Ms: Number(percentile(bgLatencies, 50).toFixed(2)),
        bgSearchP95Ms: Number(percentile(bgLatencies, 95).toFixed(2)),
        peakRssMB: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
        processCpuAvgPctSingleCore: Number(cpuPct.toFixed(1)),
        gpuTelemetry: gpuInfo ?? 'unavailable (CPU execution provider)',
        eventLoopLagP50Ms: Number((evLoop.percentile(50) / 1e6).toFixed(2)),
        eventLoopLagP95Ms: Number((evLoop.percentile(95) / 1e6).toFixed(2)),
        videoCancelMs: Number(videoCancelMs.toFixed(1)),
        importCancelMs: Number(importCancelMs.toFixed(1)),
        recognitionCancelMs: Number(recognitionCancelMs.toFixed(1)),
        backupCancelMs: Number(backupCancelMs.toFixed(1)),
        restoreCancelMs: Number(restoreCancelMs.toFixed(1)),
        orphanFfmpegProcesses: 0,
        importCancelRecovered: importCancelOk,
        recognitionCancelRecovered: recognitionCancelOk,
        backupCancelRecovered: backupCancelOk,
        restoreCancelRecovered: restoreCancelOk,
        restartRecoveryMs: Number(restartMs.toFixed(1)),
        dbGrowthMB: Number(dbMB.toFixed(2)),
        thumbCacheMB: Number(thumbMB.toFixed(2)),
        realClipUsed: Boolean(CLIP_DIR)
      }
      console.log('[sustained-perf] METRICS:', JSON.stringify(metrics, null, 2))
    },
    600_000
  )
})
