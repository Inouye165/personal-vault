// @vitest-environment node
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CatalogDatabase,
  buildDocumentContentRevision,
  doesDocumentRowRequireOcr
} from '../../src/main/services/catalog'
import { extractDocumentFromBuffer } from '../../src/main/services/documents/extractor'
import { DOCUMENT_EXTRACTION_RECIPE_VERSION } from '../../src/main/services/documents/types'
import {
  DOCUMENT_OCR_RECIPE_VERSION,
  DocumentOcrCoordinator,
  OCR_MODEL_ID,
  OCR_MODEL_LANGUAGE,
  OcrEngineSession,
  OcrModelManager,
  PINNED_OCR_MANIFEST_SHA256,
  SUPPORTED_OCR_EXTENSIONS,
  extractDocumentOcrFromBuffer
} from '../../src/main/services/documents/ocr'
import {
  DOC_SEMANTIC_EMBEDDING_DIMENSIONS,
  DocSemanticModelManager,
  DocumentSemanticCoordinator,
  type DocSemanticModelArtifactSpec
} from '../../src/main/services/documents/semantic'
import { SEMANTIC_MODEL_TOTAL_BYTES } from '../../src/main/services/semantic/manifest'
import { PHOTO_SEMANTIC_MODEL_TOTAL_BYTES } from '../../src/shared/constants/document-model-manifests'
import { AppWorkerBudget } from '../../src/main/services/worker-budget'
import { renderTextCardPng } from '../helpers/ocr-synthetic-fixtures'

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function resolveAvailableOcrModelDir(): string | null {
  const candidates = [
    process.env.PV_TEST_OCR_MODEL_IMPORT_DIR,
    resolve(process.cwd(), 'spikes', 'ocr-eval', '.model-cache', 'tessdata_fast_eng@65727574'),
    'D:\\workspace\\pv-documents-setup-trial-a57c76b\\profile\\models\\ocr\\tesseract-ocr--tessdata_fast--eng@65727574'
  ].filter((v): v is string => Boolean(v))
  for (const dir of candidates) {
    if (existsSync(join(dir, 'eng.traineddata'))) {
      return dir
    }
  }
  return null
}

function buildSyntheticDocxBuffer(options: {
  readonly paragraphs?: readonly string[]
  readonly images?: ReadonlyArray<{ readonly name: string; readonly bytes: Buffer }>
}): Buffer {
  const paragraphs = options.paragraphs ?? []
  const images = options.images ?? []

  const pXml = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')
  const imgXml = images
    .map(
      (_img, idx) =>
        `<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId${idx + 1}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
    )
    .join('')

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${pXml}
    ${imgXml}
  </w:body>
</w:document>`

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${images
    .map(
      (img, idx) =>
        `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${img.name}"/>`
    )
    .join('\n  ')}
</Relationships>`

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'
    ),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(relsXml)
  }
  for (const img of images) {
    files[`word/media/${img.name}`] = new Uint8Array(img.bytes)
  }
  return Buffer.from(zipSync(files))
}

function createFakeOcrSession(phrasesByOrder: readonly string[]): OcrEngineSession {
  let callIndex = 0
  return {
    recognizePgm: () => {
      const phrase = phrasesByOrder[callIndex] ?? ''
      callIndex += 1
      return { text: phrase, meanConfidence: 92 }
    }
  } as unknown as OcrEngineSession
}

function createSyntheticDocModel(dir: string): DocSemanticModelArtifactSpec[] {
  const files: Array<{ relativePath: string; content: Buffer }> = [
    { relativePath: 'config.json', content: Buffer.from('{"hidden_size":384}\n', 'utf8') },
    { relativePath: 'tokenizer.json', content: Buffer.from('{"version":"1.0"}\n', 'utf8') },
    {
      relativePath: 'tokenizer_config.json',
      content: Buffer.from('{"model_max_length":512}\n', 'utf8')
    },
    {
      relativePath: 'special_tokens_map.json',
      content: Buffer.from('{"cls_token":"[CLS]"}\n', 'utf8')
    },
    { relativePath: 'onnx/model_quantized.onnx', content: Buffer.from('SYNTH_ONNX_MODEL', 'utf8') }
  ]
  const specs: DocSemanticModelArtifactSpec[] = []
  for (const f of files) {
    const abs = join(dir, f.relativePath)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, f.content)
    specs.push({
      relativePath: f.relativePath,
      byteSize: f.content.byteLength,
      sha256: sha256Hex(f.content)
    })
  }
  return specs
}

function writeDeterministicDocEmbedWorker(dir: string): string {
  const workerPath = join(dir, 'mock-doc-embed-worker.cjs')
  writeFileSync(
    workerPath,
    `
const { parentPort } = require('node:worker_threads');
const DIMS = ${DOC_SEMANTIC_EMBEDDING_DIMENSIONS};
function embedText(text) {
  const vec = new Float32Array(DIMS);
  const lower = String(text || '').toLowerCase();
  if (lower.includes('azure') || lower.includes('compass') || lower.includes('4829')) vec[0] += 1;
  if (lower.includes('typed') || lower.includes('clause') || lower.includes('7104')) vec[1] += 1;
  if (lower.includes('garage') || lower.includes('addendum') || lower.includes('9315')) vec[2] += 1;
  if (vec[0] === 0 && vec[1] === 0 && vec[2] === 0) vec[3] = 1;
  let norm = 0;
  for (let i = 0; i < DIMS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIMS; i++) vec[i] /= norm;
  return vec;
}
parentPort.on('message', (msg) => {
  if (msg.type === 'abort_and_exit' || msg.type === 'unload') {
    if (msg.type === 'unload') {
      parentPort.postMessage({ id: msg.id, ok: true, nestedWorkerAttempts: 0, outboundNetworkAttempts: 0 });
    } else {
      process.exit(0);
    }
    return;
  }
  if (msg.type === 'verify_model') {
    parentPort.postMessage({ id: msg.id, ok: true, verifyResult: { ok: true }, nestedWorkerAttempts: 0, outboundNetworkAttempts: 0 });
    return;
  }
  if (msg.type === 'load_model') {
    parentPort.postMessage({ id: msg.id, ok: true, loadResult: { loaded: true, loadMs: 1, inputNames: [], outputNames: [] }, nestedWorkerAttempts: 0, outboundNetworkAttempts: 0 });
    return;
  }
  if (msg.type === 'chunk_text') {
    const text = String(msg.text || '').trim();
    const chunks = text.length > 0
      ? [{ chunkIndex: 0, charOffsetStart: 0, charOffsetEnd: text.length, contentTokenCount: 6, text }]
      : [];
    parentPort.postMessage({
      id: msg.id,
      ok: true,
      chunkResult: {
        normalizedText: text,
        normalizedCharCount: text.length,
        indexedCharCount: text.length,
        coverageRatio: 1,
        truncated: false,
        truncationReason: null,
        totalTokenCount: 6,
        uniqueIndexedTokenCount: 6,
        emittedChunkTokenSum: 6,
        maxChunksPerDocument: 100,
        maxTextCharsForIndexing: 500000,
        maxContentTokensPerChunk: 200,
        overlapTokens: 32,
        chunks
      },
      nestedWorkerAttempts: 0,
      outboundNetworkAttempts: 0
    });
    return;
  }
  if (msg.type === 'embed_chunk' || msg.type === 'embed_query') {
    const input = msg.type === 'embed_query' ? msg.query : msg.text;
    const vec = embedText(input);
    parentPort.postMessage({
      id: msg.id,
      ok: true,
      embedResult: {
        vector: vec,
        dimensions: DIMS,
        tokenCount: 6,
        rawTokenCount: 6,
        truncated: false,
        embedMs: 1
      },
      nestedWorkerAttempts: 0,
      outboundNetworkAttempts: 0
    });
  }
});
`,
    'utf8'
  )
  return workerPath
}

describe('Word (.docx) Embedded Image OCR & Search Regression', () => {
  let tempDir: string
  let docsDir: string
  let dbPath: string
  let catalog: CatalogDatabase

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-docx-ocr-'))
    docsDir = join(tempDir, 'docs')
    mkdirSync(docsDir, { recursive: true })
    dbPath = join(tempDir, 'catalog.db')
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
  })

  afterEach(() => {
    if (catalog && !catalog.isClosed()) {
      catalog.close()
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('supports .docx in OCR extension registry and detects embedded images during native extraction', async () => {
    expect(SUPPORTED_OCR_EXTENSIONS.has('.docx')).toBe(true)

    const img1 = renderTextCardPng({
      width: 960,
      height: 360,
      header: 'DOC1 RECEIPT',
      lines: ['AZURE COMPASS RECEIPT 4829']
    })
    const img2 = renderTextCardPng({
      width: 960,
      height: 360,
      header: 'PAGE TWO',
      lines: ['SECOND EMBEDDED IMAGE']
    })
    const img3 = renderTextCardPng({
      width: 960,
      height: 360,
      header: 'PAGE THREE',
      lines: ['THIRD EMBEDDED IMAGE']
    })

    const imageOnlyDocx = buildSyntheticDocxBuffer({
      images: [
        { name: 'image1.png', bytes: img1 },
        { name: 'image2.png', bytes: img2 },
        { name: 'image3.png', bytes: img3 }
      ]
    })
    const imageOnlyOutcome = await extractDocumentFromBuffer(imageOnlyDocx, '.docx')
    expect(imageOnlyOutcome.status).toBe('no_text_ocr_required')
    expect(imageOnlyOutcome.ocrCandidatePageCount).toBe(3)

    const mixedDocx = buildSyntheticDocxBuffer({
      paragraphs: ['TYPED LEASE CLAUSE 7104'],
      images: [{ name: 'image1.png', bytes: img1 }]
    })
    const mixedOutcome = await extractDocumentFromBuffer(mixedDocx, '.docx')
    expect(mixedOutcome.status).toBe('extracted')
    expect(mixedOutcome.text).toContain('TYPED LEASE CLAUSE 7104')
    expect(mixedOutcome.ocrCandidatePageCount).toBe(1)

    const textOnlyDocx = buildSyntheticDocxBuffer({
      paragraphs: ['Plain typed text only']
    })
    const textOnlyOutcome = await extractDocumentFromBuffer(textOnlyDocx, '.docx')
    expect(textOnlyOutcome.status).toBe('extracted')
    expect(textOnlyOutcome.ocrCandidatePageCount).toBe(0)
  })

  it('extracts text from embedded .docx PNG images in OCR engine and marks previously scanned .docx rows for OCR', async () => {
    const img1 = renderTextCardPng({
      width: 960,
      height: 360,
      header: 'RECEIPT',
      lines: ['AZURE COMPASS RECEIPT 4829']
    })
    const imageOnlyDocx = buildSyntheticDocxBuffer({
      images: [{ name: 'image1.png', bytes: img1 }]
    })

    const fakeSession = createFakeOcrSession(['AZURE COMPASS RECEIPT 4829'])
    const ocrOutcome = await extractDocumentOcrFromBuffer(imageOnlyDocx, '.docx', fakeSession)
    expect(ocrOutcome.status).toBe('extracted')
    expect(ocrOutcome.text).toContain('AZURE COMPASS RECEIPT 4829')
    expect(ocrOutcome.ocrPageCount).toBe(1)

    // Previously scanned catalog row (ocr_candidate_page_count = NULL) must require OCR without re-adding folders
    expect(
      doesDocumentRowRequireOcr({
        extension: '.docx',
        byte_size: 4096,
        discovery_observation_id: 1,
        filesystem_mtime_ms: 1_700_000_000_000,
        active_hash: 'a'.repeat(64),
        ext_id: 1,
        ext_discovery_observation_id: 1,
        ext_content_sha256: 'a'.repeat(64),
        ext_observed_byte_size: 4096,
        ext_observed_mtime_ms: 1_700_000_000_000,
        ext_recipe_version: DOCUMENT_EXTRACTION_RECIPE_VERSION,
        ext_status: 'no_text_ocr_required',
        ext_ocr_candidate_page_count: null
      })
    ).toBe(true)

    expect(
      doesDocumentRowRequireOcr({
        extension: '.docx',
        byte_size: 4096,
        discovery_observation_id: 1,
        filesystem_mtime_ms: 1_700_000_000_000,
        active_hash: 'a'.repeat(64),
        ext_id: 1,
        ext_discovery_observation_id: 1,
        ext_content_sha256: 'a'.repeat(64),
        ext_observed_byte_size: 4096,
        ext_observed_mtime_ms: 1_700_000_000_000,
        ext_recipe_version: DOCUMENT_EXTRACTION_RECIPE_VERSION,
        ext_status: 'extracted',
        ext_ocr_candidate_page_count: null
      })
    ).toBe(true)

    expect(
      doesDocumentRowRequireOcr({
        extension: '.docx',
        byte_size: 4096,
        discovery_observation_id: 1,
        filesystem_mtime_ms: 1_700_000_000_000,
        active_hash: 'a'.repeat(64),
        ext_id: 1,
        ext_discovery_observation_id: 1,
        ext_content_sha256: 'a'.repeat(64),
        ext_observed_byte_size: 4096,
        ext_observed_mtime_ms: 1_700_000_000_000,
        ext_recipe_version: DOCUMENT_EXTRACTION_RECIPE_VERSION,
        ext_status: 'extracted',
        ext_ocr_candidate_page_count: 0
      })
    ).toBe(false)
  })

  it('indexes and searches both image-only and mixed text+image Word documents, including pre-existing catalog rows without re-scanning', async () => {
    const img1 = renderTextCardPng({
      width: 960,
      height: 360,
      header: 'AZURE COMPASS',
      lines: ['AZURE COMPASS RECEIPT 4829']
    })
    const img2 = renderTextCardPng({
      width: 960,
      height: 360,
      header: 'GARAGE ADDENDUM',
      lines: ['EMBEDDED GARAGE ADDENDUM 9315']
    })

    const doc1Path = join(docsDir, 'Doc1.docx')
    const mixedPath = join(docsDir, 'Mixed_Lease.docx')
    const doc1Bytes = buildSyntheticDocxBuffer({
      images: [{ name: 'image1.png', bytes: img1 }]
    })
    const mixedBytes = buildSyntheticDocxBuffer({
      paragraphs: ['TYPED LEASE CLAUSE 7104'],
      images: [{ name: 'image1.png', bytes: img2 }]
    })
    writeFileSync(doc1Path, doc1Bytes)
    writeFileSync(mixedPath, mixedBytes)

    // Seed catalog as if files were already scanned in an older version (ocr_candidate_page_count = NULL)
    const db = catalog.getRawDatabaseForTesting()
    const now = Date.now()
    const srcId = Number(
      db
        .prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?);`
        )
        .run(docsDir, docsDir.toLowerCase(), now, now).lastInsertRowid
    )

    const seedDoc = (
      filePath: string,
      fileName: string,
      bytes: Buffer,
      extStatus: 'no_text_ocr_required' | 'extracted',
      nativeText: string | null
    ) => {
      const st = statSync(filePath)
      const sha = sha256Hex(bytes)
      const fileId = Number(
        db
          .prepare(
            `INSERT INTO file_locations (
               source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, '.docx', 'document', ?, ?);`
          )
          .run(srcId, filePath, filePath.toLowerCase(), fileName, now, now).lastInsertRowid
      )
      const obsId = Number(
        db
          .prepare(
            `INSERT INTO discovery_observations (
               file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current
             ) VALUES (?, ?, ?, ?, ?, ?, 1);`
          )
          .run(fileId, st.size, st.birthtimeMs, st.mtimeMs, now, now).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO hash_observations (
           file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active
         ) VALUES (?, ?, ?, ?, ?, ?, 1);`
      ).run(fileId, obsId, sha, st.size, st.mtimeMs, now)
      const rev = buildDocumentContentRevision({
        discoveryObservationId: obsId,
        byteSize: st.size,
        filesystemMtimeMs: st.mtimeMs,
        activeHash: sha
      })
      // Leave ocr_candidate_page_count NULL to simulate previously scanned Word files
      db.prepare(
        `INSERT INTO document_extractions (
           file_location_id, discovery_observation_id, content_sha256, observed_byte_size, observed_mtime_ms,
           content_revision, recipe_version, extraction_status, extracted_text, extracted_char_count,
           ocr_candidate_page_count, is_current, extracted_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?);`
      ).run(
        fileId,
        obsId,
        sha,
        st.size,
        st.mtimeMs,
        rev,
        DOCUMENT_EXTRACTION_RECIPE_VERSION,
        extStatus,
        nativeText,
        nativeText ? nativeText.length : 0,
        now
      )
      return fileId
    }

    seedDoc(doc1Path, 'Doc1.docx', doc1Bytes, 'no_text_ocr_required', null)
    seedDoc(mixedPath, 'Mixed_Lease.docx', mixedBytes, 'extracted', 'TYPED LEASE CLAUSE 7104')

    const modelsRoot = join(tempDir, 'models')
    const ocrModelSrc = join(tempDir, 'ocr-model-src')
    mkdirSync(ocrModelSrc, { recursive: true })
    const ocrModelBytes = Buffer.from('SYNTH_OCR_MODEL_V1')
    writeFileSync(join(ocrModelSrc, 'eng.traineddata'), ocrModelBytes)
    const ocrModelStatus = {
      state: 'ready' as const,
      modelId: OCR_MODEL_ID,
      modelCommit: '65727574dfcd264acbb0c3e07860e4e9e9b22185',
      modelManifestSha256: PINNED_OCR_MANIFEST_SHA256,
      language: OCR_MODEL_LANGUAGE,
      enginePackage: 'tesseract.js-core@7.0.0',
      requiredBytes: ocrModelBytes.byteLength,
      downloadedBytes: ocrModelBytes.byteLength,
      currentArtifact: null,
      verifiedAtMs: Date.now(),
      error: null,
      lastReplacementError: null
    }
    const ocrModelManager = {
      getStatus: () => ocrModelStatus,
      getArtifacts: () => [
        {
          relativePath: 'eng.traineddata',
          byteSize: ocrModelBytes.byteLength,
          sha256: sha256Hex(ocrModelBytes)
        }
      ],
      revalidateForLoading: async () => ({ ok: true as const, status: ocrModelStatus }),
      getActiveModelInstallDir: () => ocrModelSrc,
      verifyInstalledIntegrity: async () => ({
        status: ocrModelStatus,
        modelDir: ocrModelSrc
      })
    } as unknown as OcrModelManager

    // Mock OCR worker script that returns recognized text for the embedded images
    const mockOcrWorker = join(tempDir, 'mock-docx-ocr-worker.cjs')
    writeFileSync(
      mockOcrWorker,
      `
const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
parentPort.on('message', (msg) => {
  if (msg.type === 'shutdown') {
    parentPort.postMessage({ id: msg.id, type: 'shutdown_ack', ok: true, nestedWorkerAttempts: 0, outboundNetworkAttempts: 0 });
    return;
  }
  if (msg.type === 'ocr_file') {
    const st = fs.statSync(msg.sourcePath);
    const buf = fs.readFileSync(msg.sourcePath);
    const sha = createHash('sha256').update(buf).digest('hex');
    const isDoc1 = msg.sourcePath.endsWith('Doc1.docx');
    const text = isDoc1 ? 'AZURE COMPASS RECEIPT 4829' : 'EMBEDDED GARAGE ADDENDUM 9315';
    parentPort.postMessage({
      id: msg.id,
      type: 'ocr_result',
      ok: true,
      observedSha256: sha,
      observedByteSize: st.size,
      observedMtimeMs: st.mtimeMs,
      maxInputBytesUsed: 67108864,
      outcome: {
        status: 'extracted',
        recipeVersion: '${DOCUMENT_OCR_RECIPE_VERSION}',
        extractionMethod: 'ocr_image_tesseract',
        text,
        extractedCharCount: text.length,
        pageCount: 1,
        ocrPageCount: 1,
        nativeOnlyPageCount: 0,
        skippedBlankPageCount: 0,
        meanConfidence: 93,
        truncated: false,
        truncationReason: null,
        statusDetail: null,
        pageDetails: []
      },
      engineTelemetry: null,
      nestedWorkerAttempts: 0,
      outboundNetworkAttempts: 0,
      durationMs: 1
    });
  }
});
`,
      'utf8'
    )

    const budget = new AppWorkerBudget(3)
    const ocrCoordinator = new DocumentOcrCoordinator({
      catalog,
      modelManager: ocrModelManager,
      workerBudget: budget,
      workerScriptPath: mockOcrWorker
    })
    ocrCoordinator.initialize()

    const ocrDone = new Promise<Awaited<ReturnType<DocumentOcrCoordinator['startOcr']>>>(
      (resolve) => {
        const unsub = ocrCoordinator.onProgress((p) => {
          if (p.status === 'completed' || p.status === 'failed' || p.status === 'cancelled') {
            unsub()
            resolve(p)
          }
        })
      }
    )
    const initialOcr = await ocrCoordinator.startOcr({ scope: 'ocr_needed' })
    const ocrProgress =
      initialOcr.status === 'completed' || initialOcr.status === 'failed'
        ? initialOcr
        : await ocrDone
    expect(ocrProgress.status).toBe('completed')
    expect(ocrProgress.extractedItems).toBe(2)

    const docSemModelSrc = join(tempDir, 'doc-sem-src')
    mkdirSync(docSemModelSrc, { recursive: true })
    const docSemArtifacts = createSyntheticDocModel(docSemModelSrc)
    const docSemModelManager = new DocSemanticModelManager({
      modelsRootDir: modelsRoot,
      getApprovedRoots: () => [docsDir],
      getVaultRoot: () => null,
      artifacts: docSemArtifacts
    })
    await docSemModelManager.initialize()
    await docSemModelManager.importFromDirectory(docSemModelSrc)

    const embedWorker = writeDeterministicDocEmbedWorker(tempDir)
    const docSemCoordinator = new DocumentSemanticCoordinator({
      catalog,
      modelManager: docSemModelManager,
      workerBudget: budget,
      workerScriptPath: embedWorker
    })
    docSemCoordinator.initialize()
    const semJob = await docSemCoordinator.startIndexing({ scopeKind: 'unindexed_or_stale' })
    expect(semJob?.status).toBe('completed')
    expect(semJob?.indexedItems).toBe(3)

    // Search for image-only phrase in Doc1.docx
    const resImgOnly = await docSemCoordinator.searchDocuments('azure compass 4829', {
      minScore: 0.5
    })
    expect(resImgOnly.items.map((i) => i.fileName)).toContain('Doc1.docx')

    // Search for typed text in Mixed_Lease.docx
    const resTyped = await docSemCoordinator.searchDocuments('typed clause 7104', { minScore: 0.5 })
    expect(resTyped.items.map((i) => i.fileName)).toContain('Mixed_Lease.docx')

    // Search for image-only phrase in Mixed_Lease.docx
    const resMixedImg = await docSemCoordinator.searchDocuments('garage addendum 9315', {
      minScore: 0.5
    })
    expect(resMixedImg.items.map((i) => i.fileName)).toContain('Mixed_Lease.docx')

    await docSemCoordinator.shutdown()
    await ocrCoordinator.shutdown()
  })

  const realOcrModelDir = resolveAvailableOcrModelDir()
  const itIfRealOcr = realOcrModelDir ? it : it.skip
  itIfRealOcr(
    'recognizes real embedded PNG text inside Doc1.docx using Tesseract WASM OCR',
    async () => {
      const img = renderTextCardPng({
        width: 1100,
        height: 420,
        header: 'WORD IMAGE OCR',
        lines: ['AZURE COMPASS RECEIPT 4829', 'GARAGE ADDENDUM 9315']
      })
      const docxBuf = buildSyntheticDocxBuffer({
        images: [{ name: 'image1.png', bytes: img }]
      })
      const session = new OcrEngineSession()
      try {
        const init = await session.ensureInitialized(realOcrModelDir!)
        expect(init.ok).toBe(true)
        const outcome = await extractDocumentOcrFromBuffer(docxBuf, '.docx', session)
        expect(outcome.status).toBe('extracted')
        expect(outcome.text?.toUpperCase()).toContain('AZURE')
        expect(outcome.text?.toUpperCase()).toContain('COMPASS')
        expect(outcome.text?.toUpperCase()).toContain('4829')
      } finally {
        session.dispose()
      }
    }
  )

  it('keeps shared photo semantic model download size synchronized with the pinned manifest', () => {
    expect(PHOTO_SEMANTIC_MODEL_TOTAL_BYTES).toBe(SEMANTIC_MODEL_TOTAL_BYTES)
  })

  it('R2-HIGH-4. Classifies unindexed extracted/OCR documents and truncated null-text documents accurately instead of returning unknown', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pv-doc-exceptions-'))
    const docsDir = join(tempDir, 'docs')
    mkdirSync(docsDir, { recursive: true })
    const catalog = CatalogDatabase.open({ catalogPath: join(tempDir, 'catalog.db') })

    try {
      catalog.registerSource(docsDir)
      const now = Date.now()
      const rawDb = catalog.getRawDb()
      const seedExt = (
        fileName: string,
        ext: string,
        extStatus: string,
        extText: string | null,
        statusDetail: string | null
      ) => {
        const fp = join(docsDir, fileName)
        const buf = Buffer.from(`placeholder-${fileName}`)
        writeFileSync(fp, buf)
        const st = statSync(fp)
        const sha = sha256Hex(buf)
        catalog.persistDiscoveryBatch(docsDir, [
          {
            originalPath: fp,
            fileName,
            extension: ext,
            category: 'document',
            byteSize: st.size,
            birthtimeMs: st.birthtimeMs,
            mtimeMs: st.mtimeMs,
            discoveredAtMs: now
          }
        ])
        const loc = catalog.getFileLocationByPath(fp)!
        rawDb
          .prepare(
            `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)`
          )
          .run(loc.id, loc.discoveryObservationId, sha, st.size, st.mtimeMs ?? 0, now)
        const rev = buildDocumentContentRevision({
          discoveryObservationId: loc.discoveryObservationId,
          byteSize: st.size,
          filesystemMtimeMs: st.mtimeMs,
          activeHash: sha
        })
        rawDb
          .prepare(
            `INSERT INTO document_extractions (
               file_location_id, discovery_observation_id, content_sha256, observed_byte_size, observed_mtime_ms,
               content_revision, recipe_version, extraction_status, status_detail, extracted_text, extracted_char_count,
               ocr_candidate_page_count, is_current, extracted_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?);`
          )
          .run(
            loc.id,
            loc.discoveryObservationId,
            sha,
            st.size,
            st.mtimeMs,
            rev,
            DOCUMENT_EXTRACTION_RECIPE_VERSION,
            extStatus,
            statusDetail,
            extText,
            extText ? extText.length : 0,
            now
          )
        return { loc, sha, st, rev }
      }

      seedExt(
        'unindexed_native.txt',
        '.txt',
        'extracted',
        'Extracted words waiting for semantic indexing',
        null
      )
      const ocrSeed = seedExt('unindexed_ocr.pdf', '.pdf', 'no_text_ocr_required', null, null)
      rawDb
        .prepare(
          `INSERT INTO document_ocr_extractions (
             file_location_id, discovery_observation_id, content_sha256, observed_byte_size, observed_mtime_ms,
             content_revision, recipe_version, ocr_model_id, ocr_model_manifest_sha256, ocr_language,
             extraction_method, ocr_status, status_detail, extracted_text, extracted_char_count,
             page_count, ocr_page_count, native_only_page_count, skipped_blank_page_count, mean_confidence,
             truncated, truncation_reason, extracted_at_ms, is_current
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ocr_image_tesseract', 'extracted', NULL, ?, ?, 1, 1, 0, 0, 95, 0, NULL, ?, 1);`
        )
        .run(
          ocrSeed.loc.id,
          ocrSeed.loc.discoveryObservationId,
          ocrSeed.sha,
          ocrSeed.st.size,
          ocrSeed.st.mtimeMs,
          ocrSeed.rev,
          DOCUMENT_OCR_RECIPE_VERSION,
          OCR_MODEL_ID,
          PINNED_OCR_MANIFEST_SHA256,
          OCR_MODEL_LANGUAGE,
          'OCR words waiting for semantic indexing',
          39,
          now
        )
      seedExt(
        'zip_truncated.docx',
        '.docx',
        'truncated',
        null,
        'DOCX decompressed size exceeded limit'
      )

      const docSemRepo = catalog.getDocumentSemanticRepository()
      const res = docSemRepo.getUnsearchableDocuments(undefined, 50)
      const byName = new Map(res.items.map((item) => [item.fileName, item]))

      expect(byName.get('unindexed_native.txt')?.reasonCode).toBe('not_prepared')
      expect(byName.get('unindexed_ocr.pdf')?.reasonCode).toBe('not_prepared')
      expect(byName.get('zip_truncated.docx')?.reasonCode).not.toBe('unknown')
    } finally {
      try {
        catalog.close()
      } catch {
        // ignore
      }
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
