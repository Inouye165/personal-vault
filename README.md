# Personal Vault

Personal Vault is a privacy-first, offline desktop catalog and vault application designed to discover photographs and documents, support review and classification, and copy selected originals into a secured vault.

Personal Vault guarantees strict source file preservation: discovered originals are never modified, edited, or moved during discovery, indexing, or classification.

---

## Prerequisites

- **Node.js**: `v20.0.0` or higher (tested on Node `v22.18.0`)
- **npm**: `v10.0.0` or higher (tested on npm `v10.9.3`)
- **OS**: Windows x64 (supported platform for the personal desktop closeout; macOS/Linux installers and public distribution are outside current scope)

---

## Setup & Installation

For the Windows desktop setup guide, see the [Windows user guide](docs/windows-user-guide.md). For consumer usability standards, see [Consumer Experience Guidelines](docs/consumer-experience-guidelines.md). For the five-batch audit remediation tracker and Batch 1 integrity/recovery evidence, see [Audit Remediation Tracker](docs/audit-remediation-tracker.md). For performance verification, see the [Stage 8C-2 benchmark](docs/stage-8c2-windows-baseline.md). For the candidate real-library trial checklist, see the [Stage 8D trial checklist](docs/stage-8d-trial-checklist.md).

Clone or open the repository at its checkout root (e.g., `D:\workspace\personal-vault`), then install dependencies:

```bash
npm install
```

### Building the Windows Installer (Clean Checkout)

The Windows NSIS installer (`build/installer.nsh`) bundles the Microsoft-signed Visual C++ 2015–2022 Redistributable (x64) (`14.44.35211.0`, SHA-256 `cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b`), which is gitignored under `build/vc_redist.x64.exe`. On a clean checkout, download it from the pinned `download.visualstudio.microsoft.com` URL and verify it before building the installer:

```bash
npm run fetch:vcredist
npm run build:installer
```

`npm run verify:vcredist` checks both the pinned SHA-256 and the `Valid` Microsoft Authenticode signature (`CN=Microsoft Corporation`) and fails closed on any mismatch.

---

## Development

Run the Electron and React development environment with Hot Module Replacement (HMR):

```bash
npm run dev
```

---

## Verification & Quality Gates

Run the automated test suite and code quality gates:

```bash
# Build bundles first on a clean checkout (`doc-classification-worker.test.ts` runs against `out/main/document_classify_worker.js`)
npm run build

# Run unit and behavioral tests (Vitest + jsdom)
npm test

# Run strict TypeScript type checking across Node and Web targets
npm run typecheck

# Check linting rules (ESLint)
npm run lint

# Check formatting compliance (use `--end-of-line auto` on Windows checkouts with Git `core.autocrlf=true`)
npm run format:check
npx prettier --end-of-line auto --check .

# Auto-format codebase
npm run format

# Batch 4 performance regression, scale & sustained stress commands
npm run perf:quick                                        # Fast CI-safe perf regression gate (~4s)
npm run benchmark:integrity -- --preset=acceptance        # 8k catalog / 2,048 copies / 1,080 MiB
npm run benchmark:integrity -- --preset=catalog-100k      # 100k catalog scale preset
npm run benchmark:integrity -- --preset=catalog-500k      # 500k catalog scale preset
npm run benchmark:integrity -- --preset=physical-5gib     # 5 GiB unique physical I/O & AES-GCM preset
npm run stress:interruptions                              # Fault-injection & SIGKILL recovery suites
npm run stress:sustained -- --duration-minutes=125 --idle-recovery-minutes=5
npm run verify:electron-responsiveness:unpacked           # Packaged Electron UI latency probe (test mode)
```

### Runtime verification (real Electron)

A visible window is **not** proof that the app works: a broken preload still shows a window. The smoke check launches the real app on a temporary user-data directory, attaches over the DevTools protocol, and verifies that `window.api` exists, its methods return the expected values across IPC, the UI reaches the confirmed empty state, hostile navigation and popups are blocked, and no preload, renderer, or console errors occur. It exits non-zero with the reasons on failure, is bounded by a timeout, and terminates only the process tree it started.

```bash
npm run smoke:dev        # electron-vite dev server + Electron
npm run build && npm run smoke:built
npm run build:unpack && npm run smoke:unpacked
npm run verify:sqlite    # real Electron SQLite driver and catalog repository verification
npm run verify:scan      # real Electron end-to-end scan workflow and recovery verification
npm run verify:duplicates # real Electron end-to-end duplicate review and invalidation verification
npm run verify:vault     # real Electron verified vault copying and portable metadata verification
npm run verify:vault:unpacked # real Electron verified vault copying verification in unpacked desktop binary
npm run verify:photos    # real Electron photo browsing, thumbnail decoding, and cache verification
npm run verify:photos:unpacked # real Electron photo browsing verification in unpacked desktop binary
npm run verify:photo-review # real Electron photo ratings, flags, collections, and journal verification
npm run verify:photo-review:unpacked # real Electron photo review verification in unpacked desktop binary
npm run verify:similarity # real Electron visual similarity analysis and candidate review verification
npm run verify:similarity:unpacked # real Electron visual similarity verification in unpacked desktop binary
npm run verify:semantic-index # real Electron semantic model provisioning and resumable indexing verification
npm run verify:semantic-index:unpacked # real Electron semantic index verification in unpacked desktop binary
npm run verify:metadata  # real Electron photo EXIF metadata extraction and SQL filters verification
npm run verify:metadata:unpacked # real Electron photo metadata & SQL filters verification in unpacked desktop binary
npm run verify:semantic-search # real Electron natural-language photo search & ranking verification
npm run verify:semantic-search:unpacked # real Electron natural-language photo search verification in unpacked binary
npm run verify:documents # real Electron document browsing, local extraction & preview verification
npm run verify:documents:unpacked # real Electron document browsing & extraction verification in unpacked binary
npm run verify:documents-setup # real Electron unified Documents search setup UI verification
npm run verify:doc-acceptance:unpacked # real Electron contract-strict document, OCR, search & negative-control verification
npm run stage:live-backup-kits # stage separated Physical USB & Live Google Drive 20-step acceptance kits
npm run verify:backup:unpacked # real Electron local backup & restore verification in unpacked desktop binary
npm run verify:simulated-gdrive:unpacked # real Electron Simulated Google Drive backup/expiry/reconnect/restore verification in TEST MODE
npm run verify:recovery:unpacked # real Electron surviving-vault catalog recovery verification in unpacked desktop binary
npm run verify:people-pets:unpacked # real Electron People & Pets naming & UI verification in unpacked desktop binary
npm run verify:consumer-ux:unpacked # real Electron onboarding, Home & usability verification (auto-generates CI fixtures when host samples are absent)
npm run verify:ocr-foundation # real Electron Stage 7C Slice 1 offline OCR foundation verification
npm run verify:ocr-foundation:unpacked # real Electron OCR foundation verification in isolated unpacked binary
npm run verify:ocr-persistence # real Electron Stage 7C Slice 2 OCR persistence & resumable jobs verification
npm run verify:ocr-persistence:unpacked # real Electron OCR persistence verification in isolated unpacked binary
npm run verify:ocr-ui # real Electron Stage 7C Slice 3 OCR UI verification (requires local cached eng.traineddata)
npm run verify:doc-semantic-foundation # real Electron Stage 7D Slice 1 document semantic foundation verification
npm run verify:doc-semantic-foundation:unpacked # real Electron document semantic foundation verification in isolated unpacked binary
npm run verify:doc-semantic-persistence # real Electron Stage 7D Slice 2 persistence & bounded ranking verification
npm run verify:doc-semantic-persistence:unpacked # real Electron document semantic persistence verification in isolated unpacked binary
npm run verify:doc-semantic-search # real Electron Stage 7D Slice 3 document semantic search & UI verification
npm run verify:doc-semantic-search:unpacked # real Electron document semantic search verification in isolated unpacked binary
npm run verify:doc-classify-foundation # real Electron Stage 7E Slice 1 document classification foundation verification
npm run verify:doc-classify-foundation:unpacked # real Electron document classification foundation verification in isolated unpacked binary
npm run verify:doc-classify-persistence # real Electron Stage 7E Slice 2 classification persistence & journal override verification
npm run verify:doc-classify-persistence:unpacked # real Electron classification persistence verification in isolated unpacked binary
npm run verify:doc-classify-ui # real Electron Stage 7E Slice 3 classification IPC & Documents UI verification
npm run verify:doc-classify-ui:unpacked # real Electron classification UI verification in isolated unpacked binary
npm run verify:unified-search # real Electron Stage 7F Slice 3 unified photo + document search verification
npm run verify:unified-search:unpacked # real Electron unified search verification in isolated unpacked binary
npm run verify:home # real Electron Home landing page, navigation, Favorites, Collections, Memories & startup prefs verification
npm run verify:home:unpacked # real Electron Home landing page verification in isolated unpacked binary
npm run verify:people-pets # real Electron People & Pets detection, matching, naming & restart verification
npm run verify:people-pets:unpacked # real Electron People & Pets verification in isolated unpacked binary
npm run verify:backup # real Electron Stage 8B backup/restore, encrypted roundtrip & action acknowledgement verification
npm run verify:backup:unpacked # real Electron backup/restore, encrypted roundtrip & action acknowledgement verification in unpacked binary
npm run verify:recovery # real Electron Stage 8B Slice 2 vault catalog recovery verification
npm run verify:recovery:unpacked # real Electron vault catalog recovery verification in unpacked binary
npm run verify:windows-candidate # isolated Windows candidate installer payload, workflows, non-default export & NSIS lifecycle verification
```

Note: legacy Stage 7D/7E/7F unpacked verification scripts (`verify:doc-semantic-search:unpacked`, `verify:unified-search:unpacked`, `verify:doc-classify-ui:unpacked`) default to stage-specific output folders (`dist-stage-7*-verify\win-unpacked`); set `PV_UNPACKED_DIR=D:\workspace\personal-vault\dist\win-unpacked` when running them against `npm run build:unpack` or `npm run build:installer`.

Add `-- --screenshot=name.png` after `smoke:*` scripts (`npm run smoke:built -- --screenshot=shell.png`) to also save a screenshot; `smoke-*.png` files are git-ignored, other names are not.

---

## Production Build & Packaging

Build the production bundles for Electron main, preload, and the React renderer:

```bash
npm run build
```

Package an unpacked desktop application directory:

```bash
npm run build:unpack
```

The output executable is generated at:

- `dist/win-unpacked/Personal Vault.exe` (on Windows)

---

## Architecture at a Glance

- **Process Isolation**: Electron main process handles OS APIs; preload uses `contextBridge` to expose a narrowly-scoped `window.api`; renderer runs sandboxed React with zero Node.js access.
- **Runtime Validation**: All IPC channels and payloads crossing process boundaries are verified using Zod schemas.
- **Content Security Policy**: Scripts are limited to `'self'` (no remote code); the development server additionally allows its own inline preamble by hash.

---

## Supported Offline Photo-Search Workflow & Known Limitations

### End-to-End Offline User Workflow

1. **Discover & Hash Originals (`Sources & Scan`)**: Select one or more read-only source folders and run a scan job to catalog original filenames, paths, byte sizes, filesystem timestamps, and verified SHA-256 digests.
2. **Provision Offline Semantic Model (`Photos` -> `Semantic Index`)**: Explicitly import a local model folder (`semantic:import-model-folder`) or run an explicit one-time checksum-verified download (`semantic:download-model`) of the pinned `Xenova/clip-vit-base-patch32` INT8 ONNX model (`6b7c523703ae26e39be4b03774966f8571c7f523`, 7 files, `155,851,918` bytes / `148.63 MiB`) into `<userData>/models/`. No automatic startup or inference-time downloads ever occur.
3. **Extract Technical Metadata & Build Semantic Index (`Photos`)**:
   - Run **Extract Metadata** (works without a semantic model) to parse read-only EXIF/header capture dates (`DateTimeOriginal`, or `DateTimeDigitized` fallback when absent), camera/lens names, orientation-adjusted display dimensions, and container formats.
   - Run **Index Photos** to compute 512-dimensional L2-normalized CLIP image embeddings (`clip_vit_b32_224_bicubic_center_rgb_v1`) in background worker threads. Jobs support pause, cancel, resume, and crash-restart recovery with exact snapshotted scope.
4. **Search, Filter & Appearance (`Photos` Toolbar & App Menu)**:
   - Enter a natural-language query ($\le 500$ characters) in the Photos search bar and optionally combine it with rating, flag, collection, capture date range, camera, lens, minimum display resolution, file-type (`detected_format` or `filename_extension`), and `Unknown` filters.
   - Search results surface ranked matches cleanly without `% match` overlays on thumbnails. Raw similarity scores are shown inside Photograph Details rather than overlaid on thumbnails, and **Copy text** appears where extracted OCR/document text and clipboard support are available.
   - Switch between **Light** (default) and **Dark** themes from the top-right **App menu -> Appearance** selector; preferences persist locally across restarts (`localStorage`).
   - SQL filters prune candidates before cosine similarity ranking (`TopKMinHeap` for `offset + limit <= 1,000`; bounded disk-backed temporary SQLite ranker for `offset + limit > 1,000`).
   - Clear the search bar at any time to restore ordinary browsing.

### Known Limitations & Honesty Disclosures

- **Machine Inferences vs. Recorded Facts**: Semantic search rankings and raw similarity scores shown in Photograph Details are uncalibrated cosine similarity inferences from CLIP embeddings, not factual object labels, probabilities, or ground-truth classifications. Absent capture dates, cameras, lenses, or dimensions remain explicit `Unknown` (`null`) and are never fabricated from filesystem timestamps or filenames.
- **77-Token CLIP Context Window**: Queries exceeding 77 BPE tokens are truncated at 77 tokens and explicitly disclosed in the UI (`truncated: true`, `tokenCount: 77`).
- **Supported Image Formats**: JPEG, PNG, WebP, GIF (frame 0), AVIF, TIFF, and Apple HEIC/HEIF (via bundled `libheif-js` WASM) are supported for thumbnail decoding, EXIF/header extraction, and CLIP indexing. Camera RAW formats (`.cr2`, `.nef`, `.arw`, `.dng`, `.orf`, `.rw2`, `.raf`) and SVG/BMP are reported honestly as `unsupported`.
- **OS Read-Access Timestamps (`atime`)**: Source files are opened strictly read-only (`open(path, 'r')`), preserving exact bytes, SHA-256 digests, sizes, creation times (`birthtimeMs`), and modification times (`mtimeMs`). Depending on OS/mount settings, read-only opens may update the filesystem access timestamp (`atime`).
- **Stage 6 Scope Boundaries**: Face recognition, GPS map views/reverse geocoding, video indexing, document OCR/unified search (Stage 7), and cloud sync are outside Stage 6 scope.

---

## Supported Offline Document Browsing, Text Extraction, OCR, Semantic Search, Classification & Unified Search (Stages 7A–7F)

- **Browse Without Rescanning (`Documents`)**: Cataloged documents (`category = 'document'`) from existing scans appear immediately with pagination, filename and extension filters, recorded filesystem facts, SHA-256 provenance, and explicit `Unknown` values.
- **Explicit Off-Main Text Extraction (`doc_extract_v1`)**: Extraction runs only when explicitly triggered (`Extract Text` / `Extract All Text` / `Extract Filtered Text`) inside bounded background worker threads (`<= 1` document worker under the shared `<= 3` app worker budget), supporting `.txt`, `.md`, `.markdown`, `.csv`, `.tsv`, `.rtf`, text-bearing `.pdf` (`pdfjs-dist`, scripts/fonts/network disabled), and `.docx` (`fflate` + `fast-xml-parser` with entity expansion disabled).
- **Explicit Offline OCR (`doc_ocr_v1`)**: Scanned PDFs and explicitly selected raster document images can be OCR'd offline (`tesseract.js-core` WASM SIMD + SHA-256-verified `tessdata_fast` `eng.traineddata` + `pdfjs-dist`/`@napi-rs/canvas` page rasterization) under the shared `<= 3` app worker budget (`64 MiB` OCR source limit, conservative mixed-PDF page policy, dual-track persistence without overwriting native text, and never bulk-OCRing `category = 'photo'`).
- **Explicit Offline Document Semantic Search (`Stage 7D`)**: Semantic indexing and search over extracted (`Native text`) and OCR'd (`OCR text (machine-recognized)`) document tracks use a separate, explicitly provisioned offline text-embedding model (`Xenova/bge-small-en-v1.5`, 384-d, 512-token window, zero automatic downloads) inside bounded worker threads under the shared `<= 3` app worker budget, returning inert `<pre>` winning-chunk excerpts with provenance badges and explicit partial-index/coverage disclosures. Evaluation used synthetic fixtures; real-world semantic search quality across diverse document collections has not been evaluated, and original-layout document viewing remains out of scope.
- **Explicit Offline Document Classification & Reversible Clutter Filtering (`Stage 7E`)**: Pure deterministic rules (`doc_classify_rules_v1`, zero downloads, zero network calls) classify cataloged documents across purpose (`legal`, `lists`, `instructions`, `receipts`, `recipes`, distinct `Other / No structured match` vs `Unclassified / Needs text extraction or OCR`) and origin (`personal`, `software_project`, `application_system`, `unknown`). Browsing defaults to `Show all` with opt-in `Hide clutter`, scoped hidden counts + `Inspect hidden`, explicit provenance/uncertainty disclosures, durable two-phase `AnnotationJournal` user overrides, and pre-ranking SQL filtering in Stage 7D semantic search. Evaluation used synthetic corpora; real-world accuracy across diverse archives has not been evaluated.
- **Unified Multi-Modal Search (`Stage 7F`, `All Items`)**: When sources are connected (`sourceCount > 0`), the `All Items` header search runs filename matching (`getPhotosPage` / `getDocumentsPage`) alongside optional content search (`unified:search-photos` with CLIP and `unified:search-documents` with BGE), deduplicating each file to one card/row, displaying one plain deduplicated heading (`“N results for ‘query’”` or `“Showing N matches for ‘query’”`), keeping the library total separate, reusing the library’s Gallery default, List view toggle, thumbnails, document/photo viewer actions, and Details drawer, stacking Photos before Documents when both match (or showing a single type directly), rendering 2-line plain-text excerpts with exact matching words highlighted, appending more results via **Show more**, putting scope/filters inside one collapsed **Filters** control, keeping diagnostics behind **Details**, preserving queries across tab switches, and refreshing automatically when setup finishes. Photo (CLIP) and document (BGE) similarity scores remain isolated in diagnostics; missing/corrupt models in one modality never block filename matching or trigger automatic downloads. Stage 7 verification used synthetic mixed-media fixtures rather than real-world retrieval/classification accuracy benchmarks; Stage 8A–8C (selective export, backup/restore, catalog recovery, and Windows x64 NSIS packaging) are Complete and Stage 8D is ready for Ron's personal real-library trial (`docs/stage-8d-trial-checklist.md`), while public release (Stage 8E), public signing, macOS/Linux installers, and auto-updater feeds are outside current scope (see `STAGES.md`).
- **Navigation, Home Landing Page, People & Pets, Similar Photos & Duplicate Review (`Home`, `Photos`, `People & Pets`, `Documents`, `Favorites`, `Collections`, and bottom `Settings`)**: Primary sidebar navigation leads with **Home** (default startup landing page, configurable under **Settings → When Personal Vault opens** including `Last page I visited`), **Photos**, **People & Pets**, **Documents**, **Favorites**, and **Collections**, with **Settings** (housing **Backup & Restore**, vault setup, review shortcuts, appearance theme, Memories, and startup preferences) anchored at the bottom. **Home** opens directly to unified search (with deterministic named-identity lookup + disambiguation portraits), a horizontal row of pinned/recently viewed/frequent named **People & Pets** portraits, **Recent Photos and Videos**, local evidence-based **Memories** (dismissible and toggleable in Settings), optional **Recent Documents**, non-alarming **Suggestions**, a compact honest **Backup Status** bar with one-click route to **Backup & Restore**, and **Browse all files** to open the preserved **All Items** library view. Any supported entry point (**Home**, **Photos**, **People & Pets**, **Favorites**, **Collections**, **Memories**, or **Unified Search**) opens the full-size viewer with an optional **People & Pets** overlay (off during normal viewing) for identifying, correcting, drawing, or removing subject regions in place, plus an accessible Favorite toggle. Vault storage setup, selective export, and cleanup flows remain accessible without crowding everyday browsing (**All Items** or **Settings** opens **Exact duplicates**, and **Photos → `…` → Review bursts and similar photos** opens **Bursts & similar photos** with a **Back** action restoring origin state and focus). Any photo’s viewer or `...` card menu offers **Find similar**, and the search box includes **Search with a photo** (read-only local file or library photo). Near-identical burst shots are grouped under **Bursts & similar photos** so keepers and extras can be marked safely without modifying or deleting originals.
- **Document gallery** — PDF cards show the first page. Word (`.docx`) cards prefer the saved cover or a picture from the opening content, then fall back to a short excerpt. Rich text (`.rtf`), plain text, Markdown, CSV, and TSV cards show an excerpt automatically. Files without a usable preview show their file-type icon. When you select a document, its actions stay visible as you scroll. On Windows, **Open in LibreOffice Draw** opens PDFs for editing if Draw is installed. **Open document** opens other formats in your default app.
- **Document search setup** — In Documents, add a folder and scan it. Click **Make N documents searchable** once to read document text, download the local search files if not already installed (about 35 MB from Hugging Face; derived from the pinned model manifest), optionally read words from scanned PDFs and Word images under **Options** (`Read scanned pages`, off by default; additional ~4 MB download from GitHub if not already cached), and index documents for search while continuing to browse the gallery. A single status area reports live progress and gives failures one clear **Try again** action that preserves completed work. When finished, the card shrinks to one line (with **Details** when some documents couldn't be prepared), and the primary search box searches document words (`Search words inside documents, e.g. ‘my lease’`) with **Search filenames only** available as a toggle.
- **Local Backup & Recovery Key Protection (`Backup & Restore`)**: New local folders, USB/external drives, and NAS/network destinations default to **Protect my backup with a recovery key (Recommended)** (`aes-256-gcm-v1`), prompting you to create, confirm, and acknowledge safe storage of your recovery key before encrypted backup starts (or explicitly choose unencrypted storage with a plain-language privacy notice). Existing backup folders automatically detect and enforce their existing protection mode without overwriting or silently downgrading encrypted snapshots. Google Drive backups always use recovery-key encryption.
- **Inert Text Previews & Honest Statuses**: Extracted text previews render strictly as inert plain text (`<pre>`) with separate `"Extracted text"` and `"OCR text (machine-recognized)"` sections. Encrypted PDFs report `Password protected`, and unsupported formats (e.g. `.doc`, `.odt`, `.xlsx`, `.pptx`, `.epub`) report `Unsupported`.

## Searching by name

After naming people or pets, try “photos of Dobby” or “Dobby and Molly together” in Photos or Search. Use the full name or a saved alias. Everyone named must appear in the same photo. This works without setting up Smart Photo Search. Recognition can miss a photo or match the wrong pet. Review matches in People & Pets. If two names overlap, use a unique alias.

Try “Show me Dobby as a puppy”, “Dobby between six months and one year old”, “Dobby without other dogs” or “Dobby from earliest to latest” (modifiers can appear in any order, e.g. “Dobby without other dogs as a puppy”). An age search uses the exact birthday saved in People & Pets and photos with exact dates. A puppy is under one year old. The age range includes the younger age and stops just before the older one (number words up to twenty-four are supported). Undated photos appear last when sorting by date. Searching without other dogs excludes other detected dogs, including unnamed ones, while respecting corrected pet species in People & Pets. A dog that was missed during recognition may still appear, and a notice tells you when photos still need People & Pets recognition.
