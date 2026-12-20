# Document Visual Search — Implementation Status & Architecture

Updated: December 20, 2026.

## Current status: **Implemented (Migration 30 + extractor + repository + CLIP coordinator)**

Personal Vault supports four complementary, strictly separated on-device document search indexes:

1. **Native text extraction** (`src/main/services/documents/extractor.ts`: `.txt`, `.md`, `.csv`, `.tsv`, `.rtf`, `.pdf`, `.docx`).
2. **Local OCR text extraction** (`src/main/services/documents/ocr/engine.ts`: `sharp` + `libheif-js` preprocessing into Tesseract OCR for scanned PDFs/images).
3. **Local BGE text embeddings** (`src/main/services/documents/semantic/embed-worker.ts`: 384-d vectors from chunked extracted text).
4. **Local CLIP visual embeddings** (Migration 30 `document_visual_embeddings`):
   - **Bounded extractor** (`src/main/services/documents/visual-extractor.ts`): Extracts embedded images from `.docx` (`word/media/*` via `fflate`) and renders `.pdf` pages via `pdfjs-dist` + `@napi-rs/canvas` within strict page, image-count, byte, and resolution caps. Originals remain strictly read-only.
   - **Repository** (`src/main/services/catalog/document-visual-repository.ts`): Stores 512-d unit-normalized CLIP vision vectors separately from BGE text vectors, reports coverage (`totalCandidates`, `indexedDocuments`, `pendingDocuments`, `totalEmbeddings`), and formats explicit provenance labels (`"Found in image on page N"` for PDF, `"Found in embedded image (<name>)"` for DOCX).
   - **Coordinator** (`src/main/services/documents/visual-search-coordinator.ts`): Reuses the existing local CLIP ViT-B/32 vision encoder (`vision_model_quantized.onnx`) and text encoder (`embedQueryText`) with identical `CLIP_IMAGE_SIZE` / `CLIP_MEAN` / `CLIP_STD` preprocessing to index pending `.pdf` / `.docx` documents and answer visual text queries.

## Verification

- `tests/main/document-visual-extractor.test.ts` (3/3 PASS): Migration 30 schema, DOCX extraction & source SHA-256 invariance, zip-bomb/limit enforcement.
- `tests/main/document-visual-search.test.ts` (2/2 PASS): provenance formatting, end-to-end indexing of an unlabelled DOCX embedded image with zero matching text, visual retrieval by query vector, unrelated query rejection, PDF page provenance selection, and source SHA-256 invariance.

## Remaining optional follow-up

- Expose live document visual-search match rows and coverage status directly inside the Unified Search / Documents panel UI (currently BGE text + OCR search are surfaced in UI; CLIP visual matches are available through `DocumentVisualSearchCoordinator`).
- Add a packaged Electron E2E fixture with a real PDF/DOCX containing an embedded wildlife photograph when running with the pinned local CLIP model cache.
