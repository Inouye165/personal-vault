# Document Visual Search — Honest Status & Architecture Plan

Updated: December 20, 2026.

## Current status: **Not yet implemented (text + OCR only)**

Personal Vault currently indexes documents strictly via:

- Native text extraction (`src/main/services/documents/extractor.ts`: `.txt`, `.md`, `.csv`, `.tsv`, `.rtf`, `.pdf`, `.docx`).
- Local OCR text extraction (`src/main/services/documents/ocr/engine.ts`: `sharp` + `libheif-js` preprocessing into Tesseract OCR for scanned PDFs/images).
- Local BGE text embeddings (`src/main/services/documents/semantic/embed-worker.ts`: 384-d vectors from chunked extracted text).

**Therefore, a document that contains an unlabelled photograph of a buffalo (with no word "buffalo" anywhere in its native text or OCR text) cannot currently be found by searching for "buffalo".**

## Next implementation design (separate focused assignment)

1. **Bounded embedded-image extraction**: Extract embedded images from `.docx` (`word/media/*` inside zip) and rendered PDF pages (capped resolution, e.g., max 1024px long edge, max 20 pages/images per document) into disposable temporary memory/cache. Keep original documents strictly read-only.
2. **Reuse local CLIP vision encoder**: Embed extracted images with the existing local CLIP model under `AppWorkerBudget(3)` into a dedicated `document_visual_embeddings` table (never mixing raw CLIP image vectors with BGE text vectors).
3. **Provenance & partial-coverage UX**: Return matching documents with explicit page/image provenance (`"Found in image on page 3"`) and honestly report partial coverage when documents exceed the page/image cap.
4. **Acceptance fixture**: Add a deterministic PDF/DOCX containing an embedded photo with zero matching text and verify search retrieval end-to-end in packaged Electron.
