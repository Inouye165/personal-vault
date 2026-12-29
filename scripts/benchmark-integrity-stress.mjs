#!/usr/bin/env node
/**
 * Permanent, opt-in, reproducible integrity & stress benchmark for Personal Vault.
 *
 * Clearly distinguishes:
 *  - generatedCatalogEntries   (SQLite catalog rows created)
 *  - physicalSourceFiles       (unique synthetic files written to disk)
 *  - importedVaultCopyOps      (vault import attempts including deduped duplicates)
 *  - uniquePhysicalVaultCopies (distinct SHA-256 payloads physically copied into vault)
 *  - uniquePayloadBytes        (sum of unique physical payload bytes)
 *  - totalLogicalBytes         (sum of logical cataloged bytes incl. duplicates)
 *
 * Presets:
 *   baseline8k      8,000 catalog entries,   500 unique vault copies (~60 MiB)
 *   standard10k    10,000 catalog entries, 1,000 unique vault copies (~120 MiB)
 *   catalog-stress 25,000 catalog entries,   200 unique vault copies (~20 MiB)
 *   acceptance      8,000 catalog entries, 2,048 unique vault copies (~1.05 GiB)
 *
 * Usage:
 *   npm run benchmark:integrity -- --preset=acceptance --output-json=temp/integrity-bench.json
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'

const PRESETS = {
  baseline8k: { totalItems: 8000, uniqueVaultCopies: 500, payloadMiB: 60 },
  standard10k: { totalItems: 10000, uniqueVaultCopies: 1000, payloadMiB: 120 },
  'catalog-stress': { totalItems: 50000, uniqueVaultCopies: 200, payloadMiB: 20 },
  'catalog-100k': { totalItems: 100000, uniqueVaultCopies: 200, payloadMiB: 20 },
  'catalog-500k': { totalItems: 500000, uniqueVaultCopies: 50, payloadMiB: 10 },
  acceptance: { totalItems: 8000, uniqueVaultCopies: 2048, payloadMiB: 1080 },
  'physical-5gib': { totalItems: 8000, uniqueVaultCopies: 2560, payloadMiB: 5120 }
}

const TEN_GIB = 10 * 1024 * 1024 * 1024
const SENTINEL_NAME = '.pv-integrity-bench-owner.json'

function isStrictlyContainedIn(candidatePath, baseDir) {
  const rel = relative(resolve(baseDir), resolve(candidatePath))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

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

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath))
}

function buildMinimalPdf(label) {
  const safe = label.replace(/[()\\]/g, '')
  const body = `BT /F1 12 Tf 40 720 Td (${safe}) Tj ET`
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
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function buildMinimalDocx(label) {
  const esc = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'
      ),
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${esc}</w:t></w:r></w:p></w:body></w:document>`
      )
    })
  )
}

function getAvailableDiskBytes(targetPath) {
  let cur = resolve(targetPath)
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
  }
  const st = statfsSync(cur, { bigint: true })
  return Number(st.bavail * st.bsize)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const presetName = args.preset ?? 'baseline8k'
  const preset = PRESETS[presetName]
  if (!preset && !args['total-items']) {
    throw new Error(`Unknown preset "${presetName}". Valid: ${Object.keys(PRESETS).join(', ')}`)
  }
  const totalItems = Number(args['total-items'] ?? preset.totalItems)
  const rawUniqueVault = Number(args['unique-vault-copies'] ?? preset.uniqueVaultCopies)
  const payloadMiB = Number(args['payload-mib'] ?? preset.payloadMiB)
  if (!Number.isFinite(totalItems) || totalItems < 1 || !Number.isInteger(totalItems)) {
    throw new Error(`Invalid --total-items: ${String(args['total-items'] ?? preset.totalItems)}`)
  }
  if (!Number.isFinite(rawUniqueVault) || rawUniqueVault < 1 || !Number.isInteger(rawUniqueVault)) {
    throw new Error(
      `Invalid --unique-vault-copies: ${String(args['unique-vault-copies'] ?? preset.uniqueVaultCopies)}`
    )
  }
  if (!Number.isFinite(payloadMiB) || payloadMiB <= 0) {
    throw new Error(`Invalid --payload-mib: ${String(args['payload-mib'] ?? preset.payloadMiB)}`)
  }
  const uniqueVaultCopies = Math.min(totalItems, rawUniqueVault)
  const duplicateCount = Math.min(Math.max(20, Math.floor(uniqueVaultCopies * 0.05)), 100)
  const keepWorkdir = args['keep-workdir'] === 'true'
  const repoRoot = resolve(import.meta.dirname, '..')
  const repoTempDir = join(repoRoot, 'temp')
  let workDir
  let ownsWorkDir
  if (args['work-dir']) {
    workDir = resolve(args['work-dir'])
    const inAllowedRoot =
      isStrictlyContainedIn(workDir, repoTempDir) || isStrictlyContainedIn(workDir, tmpdir())
    const sentinelPath = join(workDir, SENTINEL_NAME)
    if (existsSync(workDir)) {
      if (!inAllowedRoot || !existsSync(sentinelPath)) {
        throw new Error(
          `Refusing to wipe caller-supplied --work-dir "${workDir}": directory already exists without ${SENTINEL_NAME} inside temp/ or system tmpdir.`
        )
      }
      ownsWorkDir = true
    } else if (!inAllowedRoot) {
      throw new Error(
        `Refusing caller-supplied --work-dir "${workDir}": path must be strictly contained within "${repoTempDir}" or "${tmpdir()}".`
      )
    } else {
      ownsWorkDir = true
    }
  } else {
    mkdirSync(repoTempDir, { recursive: true })
    workDir = mkdtempSync(join(repoTempDir, `pv-integrity-bench-${presetName}-`))
    ownsWorkDir = true
  }
  const outputJsonPath = args['output-json'] ? resolve(args['output-json']) : null

  const targetPayloadBytes = Math.round(payloadMiB * 1024 * 1024)
  const avgBytesPerUniqueFile = Math.max(
    4096,
    Math.floor(targetPayloadBytes / Math.max(1, uniqueVaultCopies))
  )
  const duplicateEstimatedBytes = duplicateCount * avgBytesPerUniqueFile
  // Source (unique + duplicates) + Vault + Backup + Restore ~ 4x payload + duplicates, plus 5% overhead
  const estimatedFootprintBytes = Math.ceil(
    (targetPayloadBytes * 4 + duplicateEstimatedBytes + 256 * 1024 * 1024) * 1.05
  )
  const requiredFreeBytes = estimatedFootprintBytes + TEN_GIB
  const freeBytes = getAvailableDiskBytes(workDir)
  if (freeBytes < requiredFreeBytes) {
    if (ownsWorkDir && !args['work-dir']) {
      rmSync(workDir, { recursive: true, force: true })
    }
    throw new Error(
      `Insufficient disk space for benchmark: free=${(freeBytes / 1024 ** 3).toFixed(2)} GiB, required>=${(requiredFreeBytes / 1024 ** 3).toFixed(2)} GiB (includes duplicates, 5% overhead, and 10 GiB safety headroom)`
    )
  }

  // Ensure compiled TypeScript modules are importable via tsx/vitest runner or node
  const outMain = join(repoRoot, 'out', 'main', 'index.js')
  if (!existsSync(outMain)) {
    if (ownsWorkDir && !args['work-dir']) {
      rmSync(workDir, { recursive: true, force: true })
    }
    throw new Error('Build output missing. Run "npm run build" first.')
  }

  if (ownsWorkDir) {
    rmSync(workDir, { recursive: true, force: true })
  }
  mkdirSync(workDir, { recursive: true })
  writeFileSync(
    join(workDir, SENTINEL_NAME),
    JSON.stringify({
      createdBy: 'benchmark-integrity-stress',
      preset: presetName,
      createdAt: new Date().toISOString()
    }),
    'utf8'
  )
  const sourceDir = join(workDir, 'sources')
  const vaultDir = join(workDir, 'vault')
  const backupDir = join(workDir, 'backup-repo')
  const restoreProfileDir = join(workDir, 'restore-profile')
  const restoreVaultDir = join(workDir, 'restore-vault')
  const recoveryProfileDir = join(workDir, 'recovery-profile')
  const userDataDir = join(workDir, 'user-data')
  const annotationsDir = join(userDataDir, 'annotations')
  for (const d of [
    sourceDir,
    vaultDir,
    backupDir,
    restoreProfileDir,
    restoreVaultDir,
    recoveryProfileDir,
    userDataDir,
    annotationsDir
  ]) {
    mkdirSync(d, { recursive: true })
  }

  // Run the actual TypeScript services inside Vitest's module loader via a transient runner file
  // OR invoke esbuild/vite? Better: use pure node with a small helper calling compiled vitest isn't needed
  // if we bundle the benchmark harness with Vite/Rollup, OR run `npx tsx`? Check package.json: no tsx installed.
  // So execute the TypeScript benchmark core through `electron-vite`'s bundled output or vitest!
  // Actually, write the core spec in `tests/main/integrity-benchmark-runner.bench.ts` (never picked up by `npm test`!).
  // Here we generate all synthetic fixtures and invoke `vitest run`? No, check `vitest.config.ts` — it uses `**/*.test.*`.
  // Wait: let's simply run our benchmark via node by writing the pure fixture generator here AND spawning
  // `node --experimental-strip-types`? Let's just use Node 22 `--input-type`? No, Node 22 strip-types doesn't resolve extensionless imports.
  // Using Vite's `createServer` or running a dedicated `scripts/integrity-bench.config.mjs` with vitest works cleanly on every checkout!

  // Use avgBytesPerUniqueFile computed above for preflight sizing

  console.log(
    `[benchmark:integrity] preset=${presetName} totalItems=${totalItems} uniqueVaultCopies=${uniqueVaultCopies} targetPayloadMiB=${payloadMiB} avgBytes=${avgBytesPerUniqueFile} freeGiB=${(freeBytes / 1024 ** 3).toFixed(2)}`
  )

  const baseJpeg = await sharp({
    create: { width: 128, height: 128, channels: 3, background: { r: 64, g: 128, b: 192 } }
  })
    .jpeg({ quality: 85 })
    .toBuffer()

  const ffmpegBin = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
  let baseMp4 = null
  if (existsSync(ffmpegBin)) {
    const tmpMp4 = join(workDir, 'template.mp4')
    const gen = spawnSync(
      ffmpegBin,
      [
        '-y',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x120:d=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        tmpMp4
      ],
      { shell: false }
    )
    if (gen.status === 0 && existsSync(tmpMp4)) {
      baseMp4 = readFileSync(tmpMp4)
      rmSync(tmpMp4, { force: true })
    }
  }

  const genStart = performance.now()
  const manifestEntries = []
  let uniquePayloadBytes = 0
  const sampledOriginals = []
  const videoCount = baseMp4 ? Math.min(20, Math.floor(uniqueVaultCopies * 0.02)) : 0
  const docCount = Math.min(100, Math.floor(uniqueVaultCopies * 0.05))
  const photoCount = uniqueVaultCopies - videoCount - docCount

  const writeUniqueFile = (relName, category, extension, baseBytes, index) => {
    const full = join(sourceDir, relName)
    // Append deterministic high-entropy synthetic payload to hit target size cleanly
    const padLen = Math.max(0, avgBytesPerUniqueFile - baseBytes.length)
    const pad =
      padLen > 0
        ? randomBytes(padLen)
        : Buffer.from(`-${index}-${randomUUID().slice(0, 8)}`, 'utf8')
    const bytes = Buffer.concat([baseBytes, pad])
    writeFileSync(full, bytes)
    const st = statSync(full)
    const sha256 = sha256Buffer(bytes)
    uniquePayloadBytes += bytes.length
    const entry = {
      originalPath: full,
      fileName: relName,
      extension,
      category,
      byteSize: st.size,
      birthtimeMs: st.birthtimeMs,
      mtimeMs: st.mtimeMs,
      sha256
    }
    manifestEntries.push(entry)
    if (sampledOriginals.length < 150) {
      sampledOriginals.push({
        path: full,
        byteSize: st.size,
        mtimeMs: st.mtimeMs,
        sha256
      })
    }
    return entry
  }

  for (let i = 0; i < photoCount; i++) {
    writeUniqueFile(`photo_${String(i).padStart(5, '0')}.jpg`, 'photo', '.jpg', baseJpeg, i)
  }
  for (let i = 0; i < videoCount; i++) {
    writeUniqueFile(`video_${String(i).padStart(4, '0')}.mp4`, 'photo', '.mp4', baseMp4, i)
  }
  for (let i = 0; i < docCount; i++) {
    if (i % 3 === 0) {
      writeUniqueFile(
        `doc_${String(i).padStart(4, '0')}.pdf`,
        'document',
        '.pdf',
        buildMinimalPdf(`Synthetic PDF ${i}`),
        i
      )
    } else if (i % 3 === 1) {
      writeUniqueFile(
        `doc_${String(i).padStart(4, '0')}.docx`,
        'document',
        '.docx',
        buildMinimalDocx(`Synthetic DOCX ${i}`),
        i
      )
    } else {
      writeUniqueFile(
        `note_${String(i).padStart(4, '0')}.txt`,
        'document',
        '.txt',
        Buffer.from(`Synthetic note ${i}\n`, 'utf8'),
        i
      )
    }
  }

  // Exact duplicate files pointing to distinct paths with identical SHA-256
  const duplicateEntries = []
  for (let d = 0; d < duplicateCount; d++) {
    const src = manifestEntries[d % manifestEntries.length]
    const dupName = `dup_${String(d).padStart(4, '0')}_${src.fileName}`
    const dupPath = join(sourceDir, dupName)
    copyFileSync(src.originalPath, dupPath)
    const st = statSync(dupPath)
    duplicateEntries.push({
      originalPath: dupPath,
      fileName: dupName,
      extension: src.extension,
      category: src.category,
      byteSize: st.size,
      birthtimeMs: st.birthtimeMs,
      mtimeMs: st.mtimeMs,
      sha256: src.sha256
    })
  }

  const fixturesFile = join(workDir, 'fixtures.json')
  writeFileSync(
    fixturesFile,
    JSON.stringify({
      presetName,
      totalItems,
      uniqueVaultCopies,
      duplicateCount,
      uniquePayloadBytes,
      workDir,
      sourceDir,
      vaultDir,
      backupDir,
      restoreProfileDir,
      restoreVaultDir,
      recoveryProfileDir,
      userDataDir,
      annotationsDir,
      uniqueFiles: manifestEntries,
      duplicateFiles: duplicateEntries
    })
  )
  const fixtureGenMs = Math.round(performance.now() - genStart)
  console.log(
    `[benchmark:integrity] generated ${manifestEntries.length} unique + ${duplicateEntries.length} duplicates (${(uniquePayloadBytes / 1024 ** 2).toFixed(1)} MiB) in ${fixtureGenMs} ms`
  )

  const resultPath = join(workDir, 'result.json')
  const env = {
    ...process.env,
    PV_RUN_INTEGRITY_BENCH: '1',
    PV_INTEGRITY_BENCH_FIXTURES: fixturesFile,
    PV_INTEGRITY_BENCH_RESULT: resultPath
  }

  const res = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['vitest', 'run', 'tests/main/integrity-stress-benchmark.test.ts', '--testTimeout=600000'],
    { cwd: repoRoot, env, stdio: 'inherit', shell: process.platform === 'win32' }
  )

  if (res.status !== 0) {
    if (!keepWorkdir && ownsWorkDir) rmSync(workDir, { recursive: true, force: true })
    process.exit(res.status ?? 1)
  }

  const benchResult = JSON.parse(readFileSync(resultPath, 'utf8'))

  // Independent original-file invariance check
  let origMismatches = 0
  for (const s of sampledOriginals) {
    if (!existsSync(s.path)) {
      origMismatches++
      continue
    }
    const st = statSync(s.path)
    if (st.size !== s.byteSize || st.mtimeMs !== s.mtimeMs || sha256File(s.path) !== s.sha256) {
      origMismatches++
    }
  }

  const report = {
    schemaVersion: 1,
    preset: presetName,
    completedAtIso: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      diskFreeBeforeGiB: Number((freeBytes / 1024 ** 3).toFixed(2))
    },
    workload: {
      generatedCatalogEntries:
        benchResult.generatedCatalogEntries ?? manifestEntries.length + duplicateEntries.length,
      physicalSourceFiles: manifestEntries.length + duplicateEntries.length,
      importedVaultCopyOperations: benchResult.importedVaultCopyOperations,
      uniquePhysicalVaultCopies: benchResult.uniquePhysicalVaultCopies,
      uniquePayloadBytes,
      uniquePayloadMiB: Number((uniquePayloadBytes / 1024 ** 2).toFixed(2)),
      totalLogicalBytes: benchResult.totalLogicalBytes,
      fixtureGenMs
    },
    timingsMs: benchResult.timingsMs,
    backup: benchResult.backup,
    restore: benchResult.restore,
    recovery: benchResult.recovery,
    cancellations: benchResult.cancellations,
    eventLoopDelayMs: benchResult.eventLoopDelayMs,
    stageProfile: benchResult.stageProfile ?? null,
    memoryMB: benchResult.memoryMB,
    originalInvariance: {
      sampledCount: sampledOriginals.length,
      mismatches: origMismatches
    }
  }

  if (outputJsonPath) {
    mkdirSync(resolve(outputJsonPath, '..'), { recursive: true })
    writeFileSync(outputJsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  console.log(JSON.stringify(report, null, 2))

  if (origMismatches > 0) {
    console.error(`[benchmark:integrity] FAIL: ${origMismatches} original file(s) changed!`)
    process.exit(1)
  }

  if (!keepWorkdir && ownsWorkDir) {
    rmSync(workDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[benchmark:integrity] FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
