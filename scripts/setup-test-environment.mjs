/**
 * Creates a permanent, isolated Personal Vault TEST environment outside
 * production paths, with an independent executable, Desktop/Start Menu
 * shortcuts, dedicated userData profile, vault, backup folders, and
 * synthetic photos, documents, videos, and duplicate fixtures.
 *
 * Usage:
 *   node scripts/setup-test-environment.mjs [--root=D:\workspace\pv-test-env] [--unpacked-dir=dist\win-unpacked] [--no-shortcut]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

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

function sha256Hex(bufferOrPath) {
  const hash = createHash('sha256')
  hash.update(bufferOrPath)
  return hash.digest('hex').toLowerCase()
}

function buildMinimalPdf(lines) {
  const escapedLines = lines.map((l) => l.replace(/([()\\])/g, '\\$1'))
  const streamOps = [
    'BT',
    '/F1 14 Tf',
    '36 160 Td',
    ...escapedLines.flatMap((line, idx) =>
      idx === 0 ? [`(${line}) Tj`] : ['0 -20 Td', `(${line}) Tj`]
    ),
    'ET'
  ].join('\n')

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 220] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamOps, 'latin1')} >>\nstream\n${streamOps}\nendstream\nendobj\n`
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

function buildMinimalDocx(paragraphs) {
  const body = paragraphs
    .map(
      (p) =>
        `<w:p><w:r><w:t>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</w:t></w:r></w:p>`
    )
    .join('')
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'
      ),
      'word/document.xml': strToU8(xml)
    })
  )
}

function box(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function fullBox(type, version, flags, payload) {
  const vf = Buffer.alloc(4)
  vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0)
  return box(type, Buffer.concat([vf, payload]))
}

function buildSyntheticMp4() {
  const durationSec = 2
  const width = 320
  const height = 240
  const ftypPayload = Buffer.alloc(12)
  ftypPayload.write('mp42', 0, 'ascii')
  ftypPayload.writeUInt32BE(0, 4)
  ftypPayload.write('isom', 8, 'ascii')
  const ftyp = box('ftyp', ftypPayload)

  const mvhdPayload = Buffer.alloc(96)
  mvhdPayload.writeUInt32BE(1000, 8)
  mvhdPayload.writeUInt32BE(durationSec * 1000, 12)
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload)

  const tkhdPayload = Buffer.alloc(80)
  tkhdPayload.writeUInt32BE(1, 8)
  tkhdPayload.writeUInt32BE(durationSec * 1000, 16)
  tkhdPayload.writeInt32BE(0x00010000, 36)
  tkhdPayload.writeInt32BE(0x00010000, 52)
  tkhdPayload.writeUInt32BE(width << 16, 72)
  tkhdPayload.writeUInt32BE(height << 16, 76)
  const tkhd = fullBox('tkhd', 0, 3, tkhdPayload)

  const hdlrPayload = Buffer.alloc(24)
  hdlrPayload.write('vide', 4, 'ascii')
  const hdlr = fullBox('hdlr', 0, 0, hdlrPayload)

  const stsdCount = Buffer.alloc(4)
  stsdCount.writeUInt32BE(1, 0)
  const sampleEntry = box('avc1', Buffer.alloc(24))
  const stsd = fullBox('stsd', 0, 0, Buffer.concat([stsdCount, sampleEntry]))
  const mdia = box('mdia', Buffer.concat([hdlr, box('minf', box('stbl', stsd))]))
  const videTrak = box('trak', Buffer.concat([tkhd, mdia]))

  const aTkhd = fullBox('tkhd', 0, 3, Buffer.alloc(80))
  const aHdlrPayload = Buffer.alloc(24)
  aHdlrPayload.write('soun', 4, 'ascii')
  const aHdlr = fullBox('hdlr', 0, 0, aHdlrPayload)
  const aStsd = fullBox('stsd', 0, 0, Buffer.concat([stsdCount, box('mp4a', Buffer.alloc(20))]))
  const aTrak = box(
    'trak',
    Buffer.concat([aTkhd, box('mdia', Buffer.concat([aHdlr, box('minf', box('stbl', aStsd))]))])
  )

  const moov = box('moov', Buffer.concat([mvhd, videTrak, aTrak]))
  const mdat = box('mdat', Buffer.from([0, 0, 0, 1]))
  return Buffer.concat([ftyp, mdat, moov])
}

async function createSyntheticPhoto(outPath, { width, height, color, format }) {
  const img = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: color
    }
  })
  if (format === 'png') {
    await img.png().toFile(outPath)
  } else {
    await img.jpeg({ quality: 92 }).toFile(outPath)
  }
}

function createWindowsShortcuts({ exePath, args, workingDir, description }) {
  if (process.platform !== 'win32') return []
  const escapePs = (s) => s.replace(/'/g, "''")
  const psScript = `
$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'
$paths = @(
  (Join-Path $desktop 'Personal Vault TEST.lnk'),
  (Join-Path $startMenu 'Personal Vault TEST.lnk')
)
foreach ($p in $paths) {
  $sc = $shell.CreateShortcut($p)
  $sc.TargetPath = '${escapePs(exePath)}'
  $sc.Arguments = '${escapePs(args)}'
  $sc.WorkingDirectory = '${escapePs(workingDir)}'
  $sc.Description = '${escapePs(description)}'
  $sc.Save()
  Write-Output $p
}
`
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    stdio: 'pipe',
    encoding: 'utf8'
  })
  if (res.status !== 0) {
    throw new Error(`Failed creating TEST shortcuts: ${res.stderr || res.stdout}`)
  }
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const testRoot = resolve(args.root ?? 'D:\\workspace\\pv-test-env')
  const unpackedDir = resolve(args['unpacked-dir'] ?? join(repoRoot, 'dist', 'win-unpacked'))
  const skipShortcut = args['no-shortcut'] === 'true'

  if (!existsSync(join(unpackedDir, 'Personal Vault.exe'))) {
    throw new Error(`Missing unpacked build at "${unpackedDir}". Run "npm run build:unpack" first.`)
  }

  const appDir = join(testRoot, 'app')
  const profileDir = join(testRoot, 'profile')
  const vaultDir = join(testRoot, 'vault')
  const encryptedBackupDir = join(testRoot, 'backups', 'encrypted')
  const unencryptedBackupDir = join(testRoot, 'backups', 'unencrypted')
  const photosDir = join(testRoot, 'sources', 'photos')
  const duplicatesDir = join(testRoot, 'sources', 'duplicates')
  const docsDir = join(testRoot, 'sources', 'documents')
  const videosDir = join(testRoot, 'sources', 'videos')

  for (const dir of [
    testRoot,
    profileDir,
    vaultDir,
    encryptedBackupDir,
    unencryptedBackupDir,
    photosDir,
    duplicatesDir,
    docsDir,
    videosDir
  ]) {
    mkdirSync(dir, { recursive: true })
  }

  // Refresh isolated app binary copy cleanly without touching profile/vault/backups/sources.
  rmSync(appDir, { recursive: true, force: true })
  cpSync(unpackedDir, appDir, { recursive: true, force: true })

  const origExe = join(appDir, 'Personal Vault.exe')
  const testExe = join(appDir, 'Personal Vault TEST.exe')
  renameSync(origExe, testExe)

  const copiedAppUpdate = join(appDir, 'resources', 'app-update.yml')
  if (existsSync(copiedAppUpdate)) {
    rmSync(copiedAppUpdate, { force: true })
  }

  writeFileSync(
    join(testRoot, '.pv-test-environment'),
    `${JSON.stringify({ kind: 'personal-vault-test-environment', testRoot }, null, 2)}\n`,
    'utf8'
  )

  const markerPath = join(appDir, 'resources', 'test-mode.json')
  writeFileSync(
    markerPath,
    `${JSON.stringify(
      {
        enabled: true,
        testRoot,
        userDataDir: profileDir
      },
      null,
      2
    )}\n`,
    'utf8'
  )

  // Generate synthetic fixture set
  const photo1 = join(photosDir, 'beach_sunrise.jpg')
  const photo2 = join(photosDir, 'mountain_hike.png')
  const photo3 = join(photosDir, 'city_night.jpg')
  await createSyntheticPhoto(photo1, {
    width: 640,
    height: 480,
    color: { r: 240, g: 145, b: 60 },
    format: 'jpeg'
  })
  await createSyntheticPhoto(photo2, {
    width: 640,
    height: 480,
    color: { r: 50, g: 130, b: 95 },
    format: 'png'
  })
  await createSyntheticPhoto(photo3, {
    width: 640,
    height: 480,
    color: { r: 30, g: 45, b: 110 },
    format: 'jpeg'
  })

  const dup1 = join(duplicatesDir, 'beach_sunrise_duplicate.jpg')
  copyFileSync(photo1, dup1)

  const docTxt = join(docsDir, 'household_notes.txt')
  writeFileSync(
    docTxt,
    'Synthetic TEST MODE household notes.\nSample grocery list: apples, coffee, paper towels.\n',
    'utf8'
  )
  const docPdf = join(docsDir, 'warranty_receipt.pdf')
  writeFileSync(
    docPdf,
    buildMinimalPdf([
      'SYNTHETIC TEST RECEIPT #1001',
      'Product: Camera Lens 35mm',
      'Purchase Date: 2026-01-15'
    ])
  )
  const docDocx = join(docsDir, 'travel_itinerary.docx')
  writeFileSync(
    docDocx,
    buildMinimalDocx([
      'Synthetic TEST MODE Travel Itinerary',
      'Day 1: Arrive at coastal cabin and walk shoreline trail.',
      'Day 2: Photograph lighthouse and return home.'
    ])
  )

  const videoMp4 = join(videosDir, 'family_clip.mp4')
  writeFileSync(videoMp4, buildSyntheticMp4())

  const fixturePaths = [photo1, photo2, photo3, dup1, docTxt, docPdf, docDocx, videoMp4]
  const inventory = fixturePaths.map((p) => {
    const buf = readFileSync(p)
    return {
      path: p,
      bytes: statSync(p).size,
      sha256: sha256Hex(buf)
    }
  })
  writeFileSync(
    join(testRoot, 'fixture-inventory.json'),
    `${JSON.stringify({ testRoot, fixtures: inventory }, null, 2)}\n`,
    'utf8'
  )

  const launchArgs = `--test-mode --test-root="${testRoot}" --user-data-dir="${profileDir}"`
  const launcherPath = join(testRoot, 'Launch-PersonalVault-TEST.cmd')
  writeFileSync(launcherPath, `@echo off\r\nstart "" "${testExe}" ${launchArgs}\r\n`, 'utf8')

  const shortcuts = skipShortcut
    ? []
    : createWindowsShortcuts({
        exePath: testExe,
        args: launchArgs,
        workingDir: appDir,
        description: 'Personal Vault TEST (Isolated Sandbox)'
      })

  console.log(
    JSON.stringify(
      {
        status: 'ready',
        testRoot,
        testExe,
        profileDir,
        vaultDir,
        encryptedBackupDir,
        unencryptedBackupDir,
        sourcesDir: join(testRoot, 'sources'),
        fixtureCount: inventory.length,
        launcherPath,
        shortcuts
      },
      null,
      2
    )
  )
}

main().catch((err) => {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
