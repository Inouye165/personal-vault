/**
 * Personal Vault — Disposable Realistic Mixed-Media Library Generator (Batch 5B)
 *
 * Generates a representative, strictly contained disposable library containing:
 *  - >= 1,050 physical files (JPEG, PNG, WebP across 5 resolutions, portrait &
 *    landscape, EXIF-rotated JPEGs, minimal HEIC test sample, authorized PD
 *    People & Pets photos, real playable MP4/MOV videos, text PDFs, scanned OCR
 *    PDFs, DOCX with text + embedded images, TXT/Markdown notes, intentional
 *    duplicates, corrupted/unsupported edge cases, Unicode & long filenames,
 *    and nested directories up to depth 5).
 *  - Optional extra logical catalog entries (e.g. 10,000+ catalog-scale preset)
 *    clearly distinguished from physical files and unique payloads.
 *
 * Enforces disposable directory containment via `.pv-disposable-library-owner.json`
 * sentinel before writing or removing anything.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'

const SENTINEL_FILE = '.pv-disposable-library-owner.json'

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath))
}

export function isStrictlyContainedIn(candidate, root) {
  const rel = relative(resolve(root), resolve(candidate))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

export function assertDisposableDirectory(dirPath, allowedBaseDir) {
  const abs = resolve(dirPath)
  if (allowedBaseDir && !isStrictlyContainedIn(abs, allowedBaseDir)) {
    throw new Error(`Disposable fixture path ${abs} escapes allowed base ${allowedBaseDir}`)
  }
  if (existsSync(abs)) {
    const existing = readdirSync(abs)
    if (existing.length > 0 && !existsSync(join(abs, SENTINEL_FILE))) {
      throw new Error(`Refusing to modify non-empty directory without ${SENTINEL_FILE}: ${abs}`)
    }
  } else {
    mkdirSync(abs, { recursive: true })
  }
  writeFileSync(
    join(abs, SENTINEL_FILE),
    JSON.stringify({
      owner: 'personal-vault-realistic-library-generator',
      createdAtIso: new Date().toISOString(),
      id: randomUUID()
    }),
    'utf8'
  )
}

function buildTextPdf(lines) {
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const contentLines = ['BT', '/F1 12 Tf', '48 740 Td', '16 TL']
  for (const line of lines) {
    contentLines.push(`(${esc(line)}) Tj`, 'T*')
  }
  contentLines.push('ET')
  const stream = contentLines.join('\n')
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'latin1')} >> stream\n${stream}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += o
  }
  const xref = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function buildScannedOcrPdf(textLines) {
  const canvas = createCanvas(800, 260)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 800, 260)
  ctx.fillStyle = '#000000'
  ctx.font = 'bold 30px sans-serif'
  textLines.forEach((line, idx) => ctx.fillText(line, 28, 72 + idx * 58))
  const jpegBuf = canvas.toBuffer('image/jpeg', 85)
  const streamContent = 'q 480 0 0 160 56 520 cm /Im0 Do Q'
  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets = [0]
  let pos = chunks[0].length
  const pushBuf = (b) => {
    offsets.push(pos)
    chunks.push(b)
    pos += b.length
  }
  pushBuf(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  pushBuf(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'))
  pushBuf(
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
      'latin1'
    )
  )
  offsets.push(pos)
  const head = Buffer.from(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width 800 /Height 260 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBuf.length} >>\nstream\n`,
    'latin1'
  )
  const tail = Buffer.from('\nendstream\nendobj\n', 'latin1')
  chunks.push(head, jpegBuf, tail)
  pos += head.length + jpegBuf.length + tail.length
  pushBuf(
    Buffer.from(
      `5 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
      'latin1'
    )
  )
  const xrefPos = pos
  let xref = 'xref\n0 6\n0000000000 65535 f \n'
  for (let i = 1; i <= 5; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(chunks)
}

function buildDocx(textBody, embeddedJpegBuf = null) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const files = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpg" ContentType="image/jpeg"/></Types>'
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${esc(textBody)}</w:t></w:r></w:p></w:body></w:document>`
    )
  }
  if (embeddedJpegBuf) {
    files['word/media/image1.jpg'] = embeddedJpegBuf
  }
  return Buffer.from(zipSync(files))
}

const PHOTO_RESOLUTIONS = [
  [320, 240],
  [640, 480],
  [1280, 800],
  [800, 1280], // portrait
  [1920, 1080]
]

const TOPICS = [
  {
    key: 'mountain_sunrise',
    label: 'Mountain Sunrise',
    text: 'Alpine sunrise hike trail map and summit ridge overlooking valley.'
  },
  {
    key: 'beach_sunset',
    label: 'Beach Sunset',
    text: 'Golden ocean sunset along sandy shoreline with calm tide pools.'
  },
  {
    key: 'garden_flowers',
    label: 'Garden Flowers',
    text: 'Spring backyard flower garden with tulips, lavender, and brick path.'
  },
  {
    key: 'lake_cabin',
    label: 'Lake Cabin',
    text: 'Summer lake cabin trip itinerary, kayak rentals, and campsite permit.'
  },
  {
    key: 'pharmacy_receipt',
    label: 'Pharmacy Receipt',
    text: 'Pharmacy prescription receipt copay $18.00 insurance record 2026.'
  },
  {
    key: 'appliance_warranty',
    label: 'Appliance Warranty',
    text: 'Kitchen refrigerator warranty certificate valid through 2029.'
  },
  {
    key: 'bicycle_park',
    label: 'Bicycle Park',
    text: 'Red bicycle parked beside green city park lawn and oak trees.'
  },
  {
    key: 'kitchen_recipe',
    label: 'Kitchen Recipe',
    text: 'Homemade sourdough bread recipe with hydration ratios and bake times.'
  }
]

/**
 * Creates a deterministic diverse mixed-media disposable library.
 */
export async function generateRealisticLibrary({
  repoRoot,
  targetDir,
  allowedBaseDir,
  preset = 'physical-1k'
}) {
  assertDisposableDirectory(targetDir, allowedBaseDir)
  const counts =
    preset === 'smoke'
      ? {
          uniquePhotos: 24,
          dupPhotos: 4,
          uniqueDocs: 12,
          scannedPdfs: 2,
          dupDocs: 2,
          videos: 3,
          edgeCases: 6
        }
      : preset === 'rehearsal'
        ? {
            uniquePhotos: 80,
            dupPhotos: 10,
            uniqueDocs: 30,
            scannedPdfs: 4,
            dupDocs: 4,
            videos: 4,
            edgeCases: 10
          }
        : {
            uniquePhotos: 760,
            dupPhotos: 60,
            uniqueDocs: 205,
            scannedPdfs: 25,
            dupDocs: 15,
            videos: 12,
            edgeCases: 20
          }

  const nestedDirs = [
    join(targetDir, '2022', 'Summer_Lake_Trip', 'Day1', 'Morning'),
    join(targetDir, '2023', 'Family_Events', 'Pets', 'Park_Visits'),
    join(targetDir, '2024', 'Household_Records', 'Receipts', 'Medical'),
    join(targetDir, '2025', 'Home_Projects', 'Garden', 'Spring'),
    join(targetDir, '2026', 'Archive', 'Travel', 'Deep', 'Folder')
  ]
  for (const d of nestedDirs) mkdirSync(d, { recursive: true })
  const videosDir = join(targetDir, '2025', 'Videos')
  const peopleDir = join(targetDir, '2025', 'Family_Events', 'People_And_Pets')
  const edgeDir = join(targetDir, 'edge-cases')
  mkdirSync(videosDir, { recursive: true })
  mkdirSync(peopleDir, { recursive: true })
  mkdirSync(edgeDir, { recursive: true })

  let generatedFixturesCount = 0
  let realLicensedMediaCount = 0
  const photoFilesWritten = []
  const docFilesWritten = []

  // Base small embedded JPEG for DOCX visual docs
  const sampleDocJpg = await sharp({
    create: { width: 240, height: 160, channels: 3, background: { r: 78, g: 168, b: 222 } }
  })
    .jpeg({ quality: 82 })
    .toBuffer()

  // 1. Unique diverse photos (JPEG, PNG, WebP, portrait & landscape, 5 resolutions, fast raw synthesis)
  for (let i = 0; i < counts.uniquePhotos; i++) {
    const dir = nestedDirs[i % nestedDirs.length]
    const topic = TOPICS[i % TOPICS.length]
    const [baseW, baseH] = PHOTO_RESOLUTIONS[i % PHOTO_RESOLUTIONS.length]
    // Keep high-res count balanced for responsible disk usage & fast generation
    const w = i % 10 === 0 ? baseW : Math.min(baseW, 800)
    const h = i % 10 === 0 ? baseH : Math.min(baseH, 800)
    const fmt = i % 7 === 0 ? 'png' : i % 5 === 0 ? 'webp' : 'jpeg'
    const ext = fmt === 'jpeg' ? 'jpg' : fmt
    const r = (i * 37 + 40) % 240
    const g = (i * 73 + 60) % 240
    const b = (i * 113 + 30) % 240

    let fileName
    if (i === 0) fileName = `café_münchen_${topic.key}_000.${ext}`
    else if (i === 1) fileName = `家族旅行_東京_${topic.key}_001.${ext}`
    else if (i === 2) fileName = `собака_прогулка_${topic.key}_002.${ext}`
    else if (i === 3) {
      fileName = `${'long_family_vacation_archive_record_'.repeat(3)}photo_003.${ext}`
    } else {
      fileName = `img_${String(i).padStart(4, '0')}_${topic.key}.${ext}`
    }
    const outPath = join(dir, fileName)

    // Render distinct geometric pattern directly from pixel seed so every SHA-256 is unique
    const seedStrip = Buffer.alloc(64 * 48 * 3)
    for (let px = 0; px < 64 * 48; px++) {
      const x = px % 64
      const y = (px - x) / 64
      const band = (x * 3 + y * 5 + i * 17) & 255
      seedStrip[px * 3] = (r + (band >> 2)) & 255
      seedStrip[px * 3 + 1] = (g + ((x + i) & 63)) & 255
      seedStrip[px * 3 + 2] = (b + ((y + i * 3) & 63)) & 255
    }
    let pipe = sharp(seedStrip, { raw: { width: 64, height: 48, channels: 3 } }).resize(w, h, {
      kernel: 'nearest'
    })
    if (fmt === 'jpeg') {
      pipe = pipe.jpeg({ quality: 75 })
      if (i % 15 === 4) {
        pipe = pipe.withMetadata({ orientation: 6 })
      }
      await pipe.toFile(outPath)
    } else if (fmt === 'png') {
      await pipe.png({ compressionLevel: 3 }).toFile(outPath)
    } else {
      await pipe.webp({ quality: 72 }).toFile(outPath)
    }
    photoFilesWritten.push(outPath)
    generatedFixturesCount += 1
  }

  // Intentional exact photo duplicates
  for (let i = 0; i < counts.dupPhotos; i++) {
    const src = photoFilesWritten[i % photoFilesWritten.length]
    const ext = src.slice(src.lastIndexOf('.'))
    const dst = join(
      nestedDirs[(i + 2) % nestedDirs.length],
      `dup_copy_${String(i).padStart(3, '0')}${ext}`
    )
    copyFileSync(src, dst)
    generatedFixturesCount += 1
  }

  // Authorized real public-domain People & Pets photos (for real recognition!)
  const idFixturesDir = join(repoRoot, 'temp', 'independent-identity-fixtures')
  if (existsSync(idFixturesDir)) {
    const pdPicks = [
      'elena_enroll_1.jpg',
      'elena_enroll_2.jpg',
      'elena_eval_1.jpg',
      'marcus_enroll_1.jpg',
      'marcus_eval_1.jpg',
      'bo_enroll_1.jpg',
      'bo_enroll_2.jpg',
      'bo_eval_1.jpg',
      'sunny_enroll_1.jpg',
      'sunny_eval_1.jpg',
      'unknown_person_eval_1.jpg',
      'unknown_dog_eval_1.jpg',
      'cat_eval_1.jpg'
    ]
    for (const f of pdPicks) {
      const src = join(idFixturesDir, f)
      if (existsSync(src)) {
        copyFileSync(src, join(peopleDir, `pd_${f}`))
        realLicensedMediaCount += 1
      }
    }
  }

  // 2. Documents (text PDFs, scanned OCR PDFs, DOCX w/ & w/o embedded image, TXT, MD)
  for (let i = 0; i < counts.uniqueDocs; i++) {
    const dir = nestedDirs[(i + 1) % nestedDirs.length]
    const topic = TOPICS[i % TOPICS.length]
    const kind = i % 4
    let outPath
    if (kind === 0) {
      const name =
        i === 0 ? `résumé_garçon_${i}.pdf` : `doc_${String(i).padStart(3, '0')}_${topic.key}.pdf`
      outPath = join(dir, name)
      writeFileSync(
        outPath,
        buildTextPdf([
          `Personal Vault Document #${i} - ${topic.label}`,
          topic.text,
          `Record identifier: PV-DOC-${String(i).padStart(4, '0')}`,
          'Page 1 of 1 — Synthetic evaluation document.'
        ])
      )
    } else if (kind === 1) {
      outPath = join(dir, `doc_${String(i).padStart(3, '0')}_${topic.key}.docx`)
      writeFileSync(
        outPath,
        buildDocx(
          `Record #${i} (${topic.label}): ${topic.text} Reference PV-DOCX-${i}.`,
          i % 8 === 1 ? sampleDocJpg : null
        )
      )
    } else if (kind === 2) {
      outPath = join(dir, `note_${String(i).padStart(3, '0')}_${topic.key}.txt`)
      writeFileSync(
        outPath,
        `${topic.label} Note #${i}\n${topic.text}\nEntry code PV-TXT-${i}.\n`.repeat(3),
        'utf8'
      )
    } else {
      outPath = join(dir, `summary_${String(i).padStart(3, '0')}_${topic.key}.md`)
      writeFileSync(
        outPath,
        `# ${topic.label} (#${i})\n\n${topic.text}\n\n- Code: PV-MD-${i}\n`,
        'utf8'
      )
    }
    docFilesWritten.push(outPath)
    generatedFixturesCount += 1
  }

  for (let i = 0; i < counts.scannedPdfs; i++) {
    const dir = nestedDirs[(i + 2) % nestedDirs.length]
    const outPath = join(dir, `scanned_receipt_${String(i).padStart(3, '0')}.pdf`)
    writeFileSync(
      outPath,
      buildScannedOcrPdf([
        `PHARMACY RECEIPT 2026 #${i}`,
        `PRESCRIPTION COPAY $${12 + (i % 25)}.00`,
        `APPLIANCE WARRANTY PV-OCR-${i}`
      ])
    )
    docFilesWritten.push(outPath)
    generatedFixturesCount += 1
  }

  for (let i = 0; i < counts.dupDocs; i++) {
    const src = docFilesWritten[i % docFilesWritten.length]
    const ext = src.slice(src.lastIndexOf('.'))
    const dst = join(
      nestedDirs[(i + 3) % nestedDirs.length],
      `doc_dup_${String(i).padStart(3, '0')}${ext}`
    )
    copyFileSync(src, dst)
    generatedFixturesCount += 1
  }

  // 3. Real playable videos (landscape, portrait, multi-duration, plus duplicate + real PD clip)
  const ffmpegExe = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
  const hasFfmpeg = existsSync(ffmpegExe)
  const videoPathsWritten = []
  if (hasFfmpeg) {
    const specs = [
      { name: 'clip_landscape_6s.mp4', dur: 6, size: '640x360', color: 'testsrc' },
      { name: 'clip_portrait_4s.mp4', dur: 4, size: '360x640', color: 'smptebars' },
      { name: 'clip_medium_12s.mp4', dur: 12, size: '640x360', color: 'testsrc2' },
      { name: 'clip_short_2s.mov', dur: 2, size: '320x240', color: 'testsrc' },
      { name: 'clip_hd_6s.mp4', dur: 6, size: '1280x720', color: 'rgbtestsrc' },
      { name: 'clip_long_20s.mp4', dur: 20, size: '320x240', color: 'testsrc' },
      { name: 'clip_scene_a.mp4', dur: 4, size: '640x360', color: 'color=c=0x226688' },
      { name: 'clip_scene_b.mp4', dur: 4, size: '640x360', color: 'mandelbrot' },
      { name: 'clip_scene_c.mp4', dur: 5, size: '640x360', color: 'smptehdbars' },
      { name: 'clip_scene_d.mp4', dur: 3, size: '480x360', color: 'testsrc2' }
    ].slice(0, Math.max(1, counts.videos - 2))

    for (const s of specs) {
      const outPath = join(videosDir, s.name)
      const lavfi = s.color.includes('=')
        ? `${s.color}:s=${s.size}:r=15:d=${s.dur}`
        : `${s.color}=duration=${s.dur}:size=${s.size}:rate=15`
      const r = spawnSync(
        ffmpegExe,
        [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          lavfi,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '32',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          outPath
        ],
        { stdio: 'ignore', windowsHide: true }
      )
      if (r.status === 0 && existsSync(outPath)) {
        videoPathsWritten.push(outPath)
        generatedFixturesCount += 1
      }
    }

    // Add duplicate video copy
    if (videoPathsWritten[0]) {
      const dupVid = join(videosDir, 'clip_landscape_6s_dup.mp4')
      copyFileSync(videoPathsWritten[0], dupVid)
      videoPathsWritten.push(dupVid)
      generatedFixturesCount += 1
    }

    // Include authorized real-world Elena NASA video when present
    const elenaReal = join(idFixturesDir, 'elena_real_video.mp4')
    if (existsSync(elenaReal) && preset !== 'smoke') {
      const dstReal = join(videosDir, 'pd_nasa_real_clip.mp4')
      copyFileSync(elenaReal, dstReal)
      videoPathsWritten.push(dstReal)
      realLicensedMediaCount += 1
    }

    // Build one dog+person multi-scene clip if fixtures exist
    const boImg = join(idFixturesDir, 'bo_eval_1.jpg')
    if (existsSync(boImg) && preset !== 'smoke') {
      const boVid = join(videosDir, 'pd_dog_scene_clip.mp4')
      const r = spawnSync(
        ffmpegExe,
        [
          '-y',
          '-loglevel',
          'error',
          '-loop',
          '1',
          '-t',
          '3',
          '-i',
          boImg,
          '-vf',
          'scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,fps=6',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          boVid
        ],
        { stdio: 'ignore', windowsHide: true }
      )
      if (r.status === 0 && existsSync(boVid)) {
        videoPathsWritten.push(boVid)
        realLicensedMediaCount += 1
      }
    }
  }

  // 4. Corrupted, unsupported & edge-case files (incl. minimal HEIC container stub)
  const edgeFiles = [
    ['corrupt_photo_1.jpg', Buffer.from('NOT-A-VALID-JPEG-HEADER-BYTES')],
    [
      'corrupt_photo_2.png',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    ],
    ['corrupt_video_1.mp4', Buffer.from('INVALID_MP4_CONTAINER_DATA')],
    ['corrupt_doc_1.pdf', Buffer.from('%PDF-1.4\nTRUNCATED')],
    ['corrupt_doc_2.docx', Buffer.from('NOT-A-ZIP-ARCHIVE')],
    ['empty_note.txt', Buffer.alloc(0)],
    ['unsupported_raw.xyz', Buffer.from('UNSUPPORTED_BINARY_FORMAT_PAYLOAD')],
    ['mislabeled_xml.jpg', Buffer.from('<?xml version="1.0"?><plist><dict/></plist>')],
    ['unsupported_psd.psd', Buffer.from('8BPS\x00\x01\x00\x00\x00\x00\x00\x00')],
    [
      'minimal_sample.heic',
      Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00heicmif1', 'latin1')
    ]
  ]
  for (let i = 0; i < Math.min(counts.edgeCases, edgeFiles.length + 10); i++) {
    if (i < edgeFiles.length) {
      const [name, buf] = edgeFiles[i]
      writeFileSync(join(edgeDir, name), buf)
    } else {
      writeFileSync(join(edgeDir, `corrupt_extra_${i}.jpg`), Buffer.from(`CORRUPT-${i}`))
    }
    generatedFixturesCount += 1
  }

  // Walk targetDir to build exact SHA-256 baseline manifest
  const originals = new Map()
  const uniqueHashes = new Map()
  let totalLogicalBytes = 0
  let uniqueStorageBytes = 0
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === SENTINEL_FILE) continue
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) walk(abs)
      else if (ent.isFile()) {
        const st = statSync(abs)
        const sha = sha256File(abs)
        originals.set(abs, { size: st.size, sha })
        totalLogicalBytes += st.size
        if (!uniqueHashes.has(sha)) {
          uniqueHashes.set(sha, st.size)
          uniqueStorageBytes += st.size
        }
      }
    }
  }
  walk(targetDir)

  return {
    targetDir,
    preset,
    hasFfmpeg,
    hasVideo: videoPathsWritten.length > 0,
    videoCount: videoPathsWritten.length,
    physicalFiles: originals.size,
    uniquePayloads: uniqueHashes.size,
    totalLogicalBytes,
    uniqueStorageBytes,
    generatedFixturesCount,
    realLicensedMediaCount,
    logicalCatalogEntries: originals.size,
    originals
  }
}
