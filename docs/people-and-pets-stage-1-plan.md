# Personal Vault — People & Pets: Stage 1 Architecture, Research, Feasibility & Implementation Plan

**Feature:** People & Pets — Automatic Identity Recognition, Age-Aware Search, and Life Story Timelines  
**Baseline:** `origin/main` at `312c0bbe2c25484bd9c57d0281ad223e874814fe` (Personal Vault `v0.1.2`, PR #29, SQLite `CURRENT_SCHEMA_VERSION = 24`)  
**Stage 1 Branch:** `feat/people-and-pets-stage-1` (isolated worktree `D:\workspace\pv-people-and-pets`)  
**Status:** Stage 1 Complete — Ready for Independent Review (zero production runtime changes, zero migrations, zero permanent dependencies added)

---

## 1. Current Application Architecture Audit (`312c0bbe`)

Inspecting `origin/main` (`312c0bbe`) establishes the exact extension boundaries and invariants that People & Pets must preserve:

1. **Process & Security Boundaries (`src/main`, `src/preload`, `src/shared`, `src/renderer`)**:
   - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
   - Narrow `window.api` exposed via `contextBridge` (`src/preload/index.ts`, `src/preload/photos-api.ts`); all preload dependencies except `electron` are bundled (`zod` included).
   - Bidirectional Zod validation on all IPC channels (`src/shared/contracts/channels.ts`, `src/shared/validation/ipc-schemas.ts`) with top-level frame and trusted-origin sender verification (`src/main/ipc/sender.ts`).
   - Strict CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self';`).
2. **Test Mode & Production Isolation (`src/main/test-mode.ts`, `scripts/setup-test-environment.mjs`)**:
   - Fail-closed `TEST MODE` (`Personal Vault TEST`, `--test-mode --test-root=... --user-data-dir=...` or `resources/test-mode.json`) enforces canonical `realpath` containment inside `testRoot` and explicitly rejects overlap with production `userData`, `%LOCALAPPDATA%\Personal Vault`, `%APPDATA%\Personal Vault`, `D:\organizer`, and `D:\photos`.
   - Every People & Pets model directory, derived portrait thumbnail cache, and catalog mutation will stay strictly inside `userData` and respect `testMode.assertPathAllowed(...)`.
3. **SQLite Catalog & Provenance Separation (`src/main/services/catalog/`)**:
   - `node:sqlite` (`DatabaseSync`) with WAL mode, `PRAGMA foreign_keys = ON`, and `CURRENT_SCHEMA_VERSION = 24` (`migrations.ts`).
   - Immutable discovery facts (`sources`, `file_locations`, `discovery_observations`, `hash_observations`) are strictly separated from derived metadata (`photo_technical_metadata`, `photo_semantic_embeddings`) and user annotations (`photo_annotations`, `collections`, `collection_memberships`, `saved_places`, `photo_user_places`, `saved_events`).
   - Existing `photo_technical_metadata` (`exif_tech_v2`) stores `capture_time_ms`, `capture_calendar_date`, `date_source`, `date_reliability_note`, and `display_width_px`/`display_height_px` without ever fabricating capture dates from filesystem `birthtime_ms` or `mtime_ms`.
4. **Bounded Worker Pools & Resource Budget (`src/main/services/worker-budget.ts`, `thumbnails/coordinator.ts`)**:
   - `AppWorkerBudget(3)` coordinates live `worker_threads.Worker` instances across thumbnails/metadata/semantic indexing (`<= 2` image workers), semantic search (`<= 1`), and document extraction/OCR/semantic (`<= 1`).
   - Existing `onnxruntime-node@1.31.1` ships `win32/x64` native binaries (`onnxruntime_binding.node`, `onnxruntime.dll`, `DirectML.dll`, `dxcompiler.dll`) already unpacked via `asarUnpack` in `electron-builder.json5` (Note: `electron-builder.json5` currently unpacks `node_modules/onnxruntime-node/bin/napi-v6/win32/x64/**/*`, which already includes `DirectML.dll` and `dxcompiler.dll`!).
5. **Model Provisioning & Verification (`src/main/services/semantic/model-manager.ts`, `manifest.ts`)**:
   - Explicit user-triggered provisioning only (checksum-verified HTTPS download from pinned Hugging Face commits or offline local folder import into `<userData>/models/`), canonical realpath overlap checks against source roots and vault, atomic staging, and pre-load SHA-256 verification off the main thread.
6. **Natural-Language & Unified Search (`src/main/services/search/photo-query-parser.ts`, `photo-search-coordinator.ts`, `photo-filter-sql.ts`)**:
   - `interpretPhotoQuery` deterministically strips conversational lead-ins (`"Show me ..."`), parses dates, recurring months/days, saved events, saved places, and cameras, and returns structured `InterpretedSearchFilters` + `clarification` prompts (`define_event`, `disambiguate_place`, `define_place`).
   - `PhotoSearchCoordinator` applies deterministic SQL filters via `buildPhotoFilterClauses` **before** CLIP visual ranking, answering metadata-only queries without needing the semantic model.
7. **Media Viewer & Backup (`src/renderer/src/components/MediaViewerModal.tsx`, `src/main/services/annotations/journal.ts`, `src/main/services/backup/`)**:
   - `MediaViewerModal` renders EXIF-oriented originals (`photos:get-original`) with zoom/pan/resize and keyboard navigation.
   - `AnnotationJournal` provides two-phase `fsync` + SQLite commit durability for user decisions; `BackupEngine` / `BackupRestore` capture consistent `VACUUM INTO` catalog snapshots, `AnnotationJournal`, and vault manifests with optional AES-256-GCM encryption.

---

## 2. Model Evaluation, Primary-Source License Verification & Recommendation

### 2.1 Candidate Model & License Matrix (Primary-Source Verified)

Every model candidate's license was verified directly from its primary repository (`LICENSE` / Hugging Face model card) rather than secondary summaries:

| Role                                      | Candidate                                                                                           | Primary-Source License                                                        | Commercial / Redistribution Status        | Electron / ONNX Win64 Fit                                                                       | Stage 1 Disposition                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Human Face Detection**                  | `opencv/face_detection_yunet` (`face_detection_yunet_2023mar.onnx`, 227 KiB)                        | **MIT** (`LICENSE` verified)                                                  | **Permitted**                             | Native ONNX, `[1,3,640,640]`, CPU & DirectML verified                                           | **RECOMMENDED (Primary)**                               |
| **Human Face Detection**                  | InsightFace SCRFD / RetinaFace (`buffalo_l`)                                                        | Code MIT; **Weights Non-Commercial Research Only**                            | **BLOCKED** (requires commercial license) | N/A                                                                                             | **REJECTED** (license restriction)                      |
| **Human Face Embedding**                  | `opencv/face_recognition_sface` (`face_recognition_sface_2021dec.onnx`, 36.90 MiB)                  | **Apache-2.0** (`LICENSE` verified)                                           | **Permitted**                             | Native ONNX, `[1,3,112,112]` -> 128-d, LFW ~99.60%, AgeDB-30 ~94.90%                            | **RECOMMENDED (Primary)**                               |
| **Human Face Embedding**                  | InsightFace ArcFace (`buffalo_l`)                                                                   | Code MIT; **Weights Non-Commercial Research Only**                            | **BLOCKED**                               | N/A                                                                                             | **REJECTED** (license restriction)                      |
| **Human Face Embedding**                  | `mk-minchul/AdaFace`                                                                                | Code MIT; **Weights Non-Commercial Research Only** (MSU Technologies license) | **BLOCKED**                               | N/A                                                                                             | **REJECTED** (verified `LICENSE` restricts weights)     |
| **Animal Detection**                      | `onnx-community/rtdetr_r50vd` (`onnx/model_quantized.onnx`, 43.36 MiB; base `PekingU/rtdetr_r50vd`) | **Apache-2.0** (`PekingU/rtdetr_r50vd` model card)                            | **Permitted**                             | Native ONNX, `[1,3,640,640]`, COCO `bird/cat/dog/horse/sheep/cow/bear`, CPU & DirectML verified | **RECOMMENDED (Primary)**                               |
| **Animal Detection**                      | Ultralytics YOLOv8 / YOLO11                                                                         | **AGPL-3.0** (without commercial license)                                     | **BLOCKED** (copyleft incompatible)       | N/A                                                                                             | **REJECTED**                                            |
| **Extensible Species (Rabbits / Exotic)** | `Xenova/owlvit-base-patch32` (base `google/owlvit-base-patch32`)                                    | **Apache-2.0**                                                                | **Permitted**                             | ONNX open-vocabulary detector (text prompts `"rabbit"`, `"hamster"`, `"turtle"`, etc.)          | **RECOMMENDED (Stage 4+ Optional / On-Demand Adapter)** |
| **Individual Pet Re-ID**                  | `onnx-community/dinov2-small-ONNX` (`onnx/model.onnx`, 84.41 MiB; base `facebook/dinov2-small`)     | **Apache-2.0** (`facebook/dinov2-small` model card)                           | **Permitted**                             | Native ONNX, `[1,3,224,224]` -> 384-d CLS token, CPU & DirectML verified                        | **RECOMMENDED (Primary)**                               |
| **Individual Pet Re-ID**                  | `onnx-community/dinov2-base-ONNX` (base `facebook/dinov2-base`, 768-d)                              | **Apache-2.0**                                                                | **Permitted**                             | Native ONNX (`90.9 MiB` INT8 / `346.6 MiB` FP32), higher capacity than ViT-S/14                 | **CANDIDATE UPGRADE (Adapter-swappable)**               |
| **Individual Pet Re-ID**                  | `BVRA/MegaDescriptor-L-384`                                                                         | **CC-BY-NC-4.0** (model card verified)                                        | **BLOCKED** (Non-Commercial)              | N/A                                                                                             | **REJECTED**                                            |
| **Individual Pet Re-ID**                  | `conservationxlabs/miewid-msv3`                                                                     | **Restricted** (Wildbook-hosted / explicit authorization required)            | **BLOCKED**                               | Wildlife-focused                                                                                | **REJECTED**                                            |
| **Individual Pet Re-ID**                  | `mapooon/PetFace`                                                                                   | Academic / research dataset & external GDrive weights                         | **Unclear / Non-permissive**              | Not ONNX-packaged                                                                               | **REJECTED**                                            |

### 2.2 Total Pinned Download Footprint & Model Adapter Architecture

- **Human Pack (~37.1 MiB)**: YuNet (`232,589` bytes) + SFace (`38,696,353` bytes).
- **Pet Pack (~127.8 MiB)**: RT-DETR R50vd quantized (`45,463,461` bytes) + DINOv2 ViT-S/14 (`88,513,997` bytes).
- **Combined Footprint (~164.9 MiB)** — comparable to the existing CLIP model (`148.63 MiB`) and small enough for explicit checksum-verified download or offline folder import via the `SemanticModelManager` pattern.
- **Pluggable Model Adapter Interfaces**:
  - `FaceDetectorAdapter` (`modelId`, `preprocessingVersion`, `detect(rgb, w, h) -> DetectedFace[]`)
  - `FaceEmbedderAdapter` (`modelId`, `preprocessingVersion`, `dimensions`, `embedAlignedFace(rgb112) -> Float32Array`)
  - `AnimalDetectorAdapter` (`modelId`, `preprocessingVersion`, `supportedSpecies`, `detect(rgb, w, h) -> DetectedAnimal[]`)
  - `PetEmbedderAdapter` (`modelId`, `preprocessingVersion`, `dimensions`, `embedCrop(rgbCrop) -> Float32Array`)
- Every stored embedding row persists `model_id`, `model_commit`, `model_manifest_sha256`, `preprocessing_version`, and `vector_dimensions` so future model upgrades (e.g., DINOv2 ViT-B/14 or a future Apache-2.0 pet-face re-ID model) trigger clean incremental re-embedding without touching identities, birthdays, relationships, or user confirmations.

### 2.3 Extensible Species Support (Rabbits and Household Pets)

- **Built-in COCO species (`RT-DETR`)**: `dog`, `cat`, `bird`, `horse` (+ `sheep`, `cow`, `bear` mapped if present).
- **Rabbits & other household pets (`hamster`, `guinea pig`, `ferret`, `reptile`)**:
  1. **Schema & UI species registry** (`species_code` extensible string table/enum rather than fixed `CHECK (species IN ('dog', 'cat'))` on identities; canonical codes `human`, `dog`, `cat`, `bird`, `rabbit`, `horse`, `other_pet`).
  2. **Manual region tagging (Stage 2)** works immediately for **any** species (including rabbits) and feeds crops directly into the DINOv2 visual embedder (`PetEmbedderAdapter`) so confirmed rabbit observations gain embeddings immediately without waiting for an automatic rabbit detector.
  3. **Optional Stage 4+ Open-Vocabulary Adapter (`Xenova/owlvit-base-patch32`, Apache-2.0)**: User can optionally enable `"Also look for rabbits & small pets"` (downloads/runs OWL-ViT on demand) rather than forcing 640+ queries across every photo by default.

---

## 3. Stage 1 Feasibility & Measured Evaluation Results

All Stage 1 feasibility benchmarks ran inside **real Electron `45.2.3`** (`Node 24.22.2`, `ELECTRON_RUN_AS_NODE=1`) using `worker_threads` on the target Windows desktop (**Intel Core i9-13900K**, **NVIDIA GeForce RTX 4070 Ti 12 GiB**, `D:\workspace\pv-people-pets-eval-cache\stage-1-eval-report.json`).

### 3.1 Measured Performance: CPU vs. DirectML GPU

| Pipeline / Metric             | CPU (`cpu`)                     | DirectML (`dml`, RTX 4070 Ti)                          | Speedup / Notes                                                    |
| ----------------------------- | ------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------ |
| **Human Cold Model Load**     | `128.79 ms`                     | `567.76 ms`                                            | DirectML compiles GPU graph once at load                           |
| **Human Warm Mean / Photo**   | `31.49 ms` (`31.76 img/s`)      | `14.99 ms` (`66.71 img/s`)                             | **2.10× faster** on DirectML                                       |
| **Pet Cold Model Load**       | `630.47 ms`                     | `906.43 ms` (+ `1,370.21 ms` 1st-image shader compile) | One-time warmup cost                                               |
| **Pet Warm Mean / Photo**     | `692.89 ms` (`1.44 img/s`)      | `90.70 ms` (`11.03 img/s`)                             | **7.64× faster** on DirectML (~12 min vs ~92 min for 7,921 photos) |
| **Process RSS**               | `851.47 MiB`                    | `765.68 MiB`                                           | Includes Electron + Sharp + all 4 ONNX models loaded sequentially  |
| **Parent Event-Loop Delay**   | `16.29 ms` p95 / `21.15 ms` max | `16.34 ms` p95 / `22.20 ms` max                        | Zero main-thread blocking                                          |
| **Bitwise Source Invariance** | `100%` unchanged (23/23 files)  | `100%` unchanged (23/23 files)                         | Verified via pre/post SHA-256                                      |

**Execution Provider Strategy**:

- Default to `['dml', 'cpu']` fallback on Windows x64 when DirectML initializes cleanly (with a user-accessible Settings toggle `"Use GPU acceleration when available"` under Advanced Settings, and automatic safe fallback to `['cpu']` if a DirectML session creation or first inference throws, e.g., on older laptops or driver bugs).
- Unload recognition ONNX sessions after idle timeout (e.g., 30 seconds after batch completion) so ~500–800 MiB of worker memory is reclaimed when the user returns to normal photo browsing.

### 3.2 Measured Recognition Accuracy (20 Public Domain / CC-BY Wikimedia Commons Photos + 2 Derived Edge Cases)

Reference and query sets were strictly separated (zero duplicate or burst leakage).

#### Human Recognition (`YuNet` + `SFace` 128-d, unified application thresholds `autoSimilarity = 0.42`, `reviewSimilarity = 0.28`, `autoMargin = 0.06`, `clusterSimilarity = 0.45`):

- **Detection**: `9/9` faces detected across single portraits and 4-person `obama_family_2011_multi`; `0` false positives on negative landscape.
- **Same-Identity Cosine Similarity**: `min = 0.2377` (only for the 2 unindexed daughters in the family photo; for the 6 indexed face queries: `min = 0.4319`, `mean = 0.6472`, `max = 0.7882`).
- **Different-Identity Cosine Similarity**: `min = -0.0879`, `mean = 0.1248`, `max = 0.2660`.
- **Cross-Age Portrait Result**: `Albert Einstein 1921` (age ~42) matched `Einstein 1947` (age ~68, **26-year gap**) at `0.6640`, and `Einstein 1951` (30-year gap, non-neutral tongue-out expression) at `0.4319` (vs max distractor `0.2027`).
- **EXIF Orientation 6**: Detected `1/1` upright face with `0.9983` cosine similarity to upright reference.
- **Corrupt JPEG**: Failed closed (`DECODE_OR_INFERENCE_FAILED`) without crashing worker.
- **Application Metrics (`humanEvalApp`, 9 queries: 6 known, 3 unknown)**: Auto-Precision `100% (6/6)`, Auto-Recall `100% (6/6 known)`, FAR `0%`, Unknown Distractors (`Curie` `0.2660`, two daughters `0.2377` / `0.2486`) all rejected as `unknown` (`0%` false accepts), Review Workload `0%` (historic `0.363` comparison routed Curie to `needs_review` with `11.1%` review workload).
- **Automatic Grouping (`clusterSimilarity = 0.45`, 13 observations across 5 subjects)**: `7` clusters formed, `0` incorrect merges, `1` incorrect split (`Einstein 1951` at `0.4319 < 0.45`).

#### Pet Recognition (`RT-DETR R50vd` + `DINOv2 ViT-S/14` 384-d `center_patch_cls` tight crop, unified application thresholds `autoSimilarity = 0.78`, `reviewSimilarity = 0.56`, `autoMargin = 0.08`, `clusterSimilarity = 0.74`):

- **Detection**: `8/8` animals detected (including both Golden Retrievers in `golden_unknown_two_dogs` at `0.96`, and separate dog detections in family/people scenes); `0` false positives on negative landscape.
- **Same-Breed Lookalike Discrimination (Bo Obama vs. Sunny Obama — both black Portuguese Water Dogs)**:
  - `bo_query_lawn`: Bo `0.7902` vs Sunny `0.6201` (margin `+0.1701`) -> `auto_matched` Bo.
  - `bo_query_with_family` (dog small in scene with people): Bo `0.6319` vs Sunny `0.5375` -> `needs_review` (correct top-1 = Bo).
  - `sunny_query_2013`: Sunny `0.9027` vs Bo `0.6458` (margin `+0.2569`) -> `auto_matched` Sunny.
  - `sunny_query_2014` (dog with people): Sunny `0.6850` vs Bo `0.5211` -> `needs_review` (correct top-1 = Sunny).
  - `golden_unknown_two_dogs`: Both dogs scored near 0 (`0.0371`, `0.0201`) -> `unknown`.
  - `socks_cat_query`: `0.8566` -> `auto_matched` Socks; `larry_cat_unknown`: `0.4006` -> `unknown`.
- **Application Metrics (`petEvalApp`, 8 queries: 5 known, 3 unknown)**: Auto-Precision `100% (3/3)`, Auto-Recall `60% (3/5)`, Top-1 + Review Recall `100% (5/5)`, FAR `0%`, Unknown False Accept `0% (0/3)`, Review Workload `25% (2/8)`.
- **Automatic Grouping (`clusterSimilarity = 0.74`, 11 observations across 4 subjects)**: `7` clusters formed, `0` incorrect merges, `3` splits (conservative threshold intentionally avoids merging Bo/Sunny or distant poses automatically).

### 3.3 Explicit Evaluation Limitations (Critical for Acceptance)

1. **Cross-Age Pet Gap**: The public-domain Wikimedia Commons corpus does **not** contain puppy-to-adult longitudinal sequences of the same individual dog. Cross-age individual pet recognition (e.g., Dobby at 2 months vs 6 months vs 3 years vs similar adult dogs) is **not yet empirically measured**. Stage 4/9 acceptance for Dobby requires testing on separately authorized longitudinal photographs of Dobby, Molly, and Charlotte provided by Ron (never accessed from production without explicit authorization in an isolated test copy).
2. **DINOv2 Whole-Body Sensitivity**: Because DINOv2 embeds the full RT-DETR bounding box (which includes background grass/floor and pose variations), `sunny_query_2013` vs `bo_ref` scored `0.6809` while `bo_query_with_family` vs `bo_ref` scored `0.6016`. Therefore:
   - Pet auto-matching **must** stay conservative (high precision + margin threshold), routing uncertain crops to `needs_review`.
   - Multi-reference confirmed examples across environments (indoors, outdoors, lying down, standing) and age bands are essential so a single studio portrait never limits matching.
   - Stage 4 will evaluate `dinov2-base` (768-d) and foreground/head-focused multi-crop pooling in the isolated harness before finalizing pet thresholds.

---

## 4. Age-Aware Matching & Safe User-Correction Learning Architecture

### 4.1 Five Explicit Observation States (No Implicit Trust)

Every `identity_observations` assignment maintains explicit provenance in `assignment_state`:

1. `confirmed` — Explicitly verified or tagged by the user (only `confirmed` observations enter the trusted reference bank!).
2. `auto_matched` — High-confidence automatic match (`rawVisualScore >= autoThreshold`, `margin >= marginThreshold`, no pre-birth conflict, not rejected). Never promoted automatically to a trusted training reference.
3. `needs_review` — Plausible candidate(s) (`reviewThreshold <= rawVisualScore < autoThreshold`, narrow competing margin, or pre-birth conflict) awaiting user decision.
4. `unknown` — Clustered into an unnamed group or left unassigned (`< reviewThreshold` against known identities).
5. `user_rejected` (stored per `(observation_id, identity_id)` in `identity_observation_rejections`) — Persistent negative feedback; survives restarts, rescans, and reindexing. Never re-suggested unless the user explicitly clears rejections or a major model upgrade re-evaluates with user-visible explanation.

### 4.2 Age-Aware Multi-Reference Bank & Temporal Rules

- **No Single-Centroid Collapse**: Instead of averaging all photos of Dobby into one adult-dominated centroid vector, each identity maintains a **stratified reference bank** (`identity_references`) partitioned by **life-stage age buckets** (for pets: `<3m`, `3–6m`, `6–12m`, `1–2y`, `2–5y`, `5–9y`, `9y+`; for humans: `0–1y`, `1–3y`, `3–7y`, `7–13y`, `13–20y`, `20–35y`, `35–55y`, `55–75y`, `75y+`, plus an `undated` bucket), capped cleanly (e.g. up to 5 highest-quality diverse confirmed references per bucket) so hundreds of adult photos never drown out puppyhood or infancy references.
- **Soft Age-Proximity Supporting Evidence**:
  - Only invoked when **both** the query observation's photo and a reference observation have **reliable** capture dates (`reliable_exif` or `user_verified`) and the identity has a known birthday (`exact`, `approximate`, or `year`).
  - Computes soft bounded age proximity bonus (`ageBoostWeight * exp(-|obsAge - refAge| / scaleYears)`) — **never** imposes a hard age exclusion based on AI-estimated apparent age.
- **Pre-Birth Guard**:
  - When a photo has a **reliable** capture date (`reliable_exif` or `user_verified`) strictly preceding a confirmed `exact` or `year` birthday (beyond a 2-day clock-skew grace window), automatic assignment (`auto_matched`) is blocked; if visual score is strong, it routes to `needs_review` with a plain-language notice (_"Photo date is before Dobby's birthday — please check the date or identity"_).
  - Unreliable dates (`unreliable_camera_clock`, scanned old photos, screenshots, `unknown`) **never** trigger pre-birth exclusion.
- **User Date Annotations (Fact vs. Annotation Separation)**:
  - Add `photo_user_date_annotations` (separate from `photo_technical_metadata` and immutable `discovery_observations`). Users can enter an exact or approximate corrected capture date (`"Summer 1998"`, `"2019-06"`, `"1985"`), mark a camera clock as unreliable, and undo/clear it without altering original EXIF or filesystem timestamps.

### 4.3 Incremental Recalculation & Anti-Drift Guarantees

- Only `confirmed` observations become reference vectors.
- Following any user **confirm**, **reject**, **assign different**, **merge**, **split**, or **delete**, a bounded incremental matcher (`recomputeAffectedSuggestions`) re-evaluates only affected `unknown` and `needs_review` observations (not `confirmed` observations and never overriding `identity_observation_rejections`), preserving all prior user decisions.
- Every mutable user action records a reversible entry in `identity_action_history` (and portable `AnnotationJournal`) enabling **Undo** for naming, confirming, rejecting, reassigning, merging, and unassigning.

---

## 5. Normalized SQLite Schema & Migration Strategy (Migration 25+)

Designed to extend `CURRENT_SCHEMA_VERSION = 24` transactionally inside `src/main/services/catalog/migrations.ts`:

### 5.1 Core Tables

1. **`identities`**:
   - `id TEXT PRIMARY KEY` (stable UUID v4, survives backup/restore & merges)
   - `kind TEXT NOT NULL CHECK (kind IN ('person', 'pet'))`
   - `species TEXT NOT NULL` (`'human'`, `'dog'`, `'cat'`, `'bird'`, `'rabbit'`, `'horse'`, `'other_pet'`)
   - `display_name TEXT` (`NULL` for unnamed auto-discovered groups)
   - `normalized_name TEXT`
   - `is_named INTEGER NOT NULL DEFAULT 0 CHECK (is_named IN (0, 1))`
   - `birth_precision TEXT NOT NULL DEFAULT 'unknown' CHECK (birth_precision IN ('exact', 'approximate', 'year', 'unknown'))`
   - `birth_date_iso TEXT` (`YYYY-MM-DD`, nullable)
   - `birth_year INTEGER` (nullable)
   - `birth_window_days INTEGER` (for approximate birthdays)
   - `death_date_iso TEXT` (nullable)
   - `preferred_observation_id TEXT` (FK -> `identity_observations(id)` ON DELETE SET NULL)
   - `recognition_enabled INTEGER NOT NULL DEFAULT 1 CHECK (recognition_enabled IN (0, 1))`
   - `is_hidden INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden IN (0, 1))`
   - `is_ignored_unknown INTEGER NOT NULL DEFAULT 0 CHECK (is_ignored_unknown IN (0, 1))`
   - `merged_into_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL` (soft tombstone redirect for stable links/undo, or cleared on purge)
   - `created_at_ms INTEGER NOT NULL`, `updated_at_ms INTEGER NOT NULL`
2. **`identity_aliases`**:
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`
   - `identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE`
   - `alias TEXT NOT NULL`, `normalized_alias TEXT NOT NULL`
   - `UNIQUE (identity_id, normalized_alias)`
3. **`identity_relationships`**:
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`
   - `identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE`
   - `related_to_identity_id TEXT REFERENCES identities(id) ON DELETE CASCADE` (`NULL` when relative to the vault owner/family role, e.g., `"daughter"`, `"grandchild"`, `"pet"`)
   - `relationship_label TEXT NOT NULL`, `normalized_label TEXT NOT NULL`
   - `source TEXT NOT NULL DEFAULT 'user' CHECK (source = 'user')` (never AI-inferred)
   - `created_at_ms INTEGER NOT NULL`
4. **`identity_observations`** (one row per detected or manually drawn subject region):
   - `id TEXT PRIMARY KEY` (stable UUID v4)
   - `file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE`
   - `discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE`
   - `content_sha256 TEXT` (nullable if unhashed, populated when verified)
   - `content_revision TEXT NOT NULL` (`rev:<discoveryId>:<byteSize>:<mtime>:<sha256>`)
   - `media_kind TEXT NOT NULL DEFAULT 'photo' CHECK (media_kind IN ('photo', 'video'))`
   - **Future Video Extension Columns** (nullable for still photos; zero-cost schema readiness):
     - `video_timestamp_ms INTEGER`
     - `video_end_timestamp_ms INTEGER`
     - `video_track_id TEXT`
   - `subject_kind TEXT NOT NULL CHECK (subject_kind IN ('human_face', 'pet', 'manual'))`
   - `species TEXT NOT NULL`
   - `bbox_x REAL NOT NULL`, `bbox_y REAL NOT NULL`, `bbox_w REAL NOT NULL`, `bbox_h REAL NOT NULL` (normalized `[0, 1]` in **display/EXIF-oriented** image coordinates!)
   - `landmarks_json TEXT` (optional 5-point landmarks in normalized coords)
   - `detection_source TEXT NOT NULL CHECK (detection_source IN ('auto_detector', 'user_manual'))`
   - `detector_model_id TEXT`, `detector_version TEXT`
   - `detection_confidence REAL`
   - `quality_score REAL` (sharpness/exposure/face-size heuristic for portrait & Watch Them Grow selection)
   - `identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL`
   - `assignment_state TEXT NOT NULL DEFAULT 'unknown' CHECK (assignment_state IN ('confirmed', 'auto_matched', 'needs_review', 'unknown'))`
   - `suggested_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL`
   - `suggestion_score REAL`, `suggestion_margin REAL`, `suggestion_reason TEXT`
   - `cluster_id TEXT` (unnamed cluster grouping ID prior to naming)
   - `is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))`
   - `created_at_ms INTEGER NOT NULL`, `updated_at_ms INTEGER NOT NULL`
5. **`identity_embeddings`** (content-addressed / model-versioned, strictly separable & regenerable):
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`
   - `observation_id TEXT NOT NULL REFERENCES identity_observations(id) ON DELETE CASCADE`
   - `content_sha256 TEXT` (allows instant reuse when identical file content appears at a second path / duplicate!)
   - `model_id TEXT NOT NULL`, `model_commit TEXT NOT NULL`, `model_manifest_sha256 TEXT NOT NULL`
   - `preprocessing_version TEXT NOT NULL`
   - `dimensions INTEGER NOT NULL`
   - `vector_blob BLOB NOT NULL` (L2-normalized `Float32Array` bytes)
   - `created_at_ms INTEGER NOT NULL`
   - `UNIQUE (observation_id, model_id, model_manifest_sha256, preprocessing_version)`
6. **`identity_observation_rejections`**:
   - `observation_id TEXT NOT NULL REFERENCES identity_observations(id) ON DELETE CASCADE`
   - `identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE`
   - `rejected_at_ms INTEGER NOT NULL`
   - `PRIMARY KEY (observation_id, identity_id)`
7. **`identity_references`**:
   - `observation_id TEXT PRIMARY KEY REFERENCES identity_observations(id) ON DELETE CASCADE`
   - `identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE`
   - `age_bucket TEXT NOT NULL`, `age_at_photo_years REAL`
   - `created_at_ms INTEGER NOT NULL`
8. **`photo_user_date_annotations`** (separate user-supplied date corrections / overrides):
   - `file_location_id INTEGER PRIMARY KEY REFERENCES file_locations(id) ON DELETE CASCADE`
   - `date_precision TEXT NOT NULL CHECK (date_precision IN ('exact', 'month', 'year', 'range', 'unreliable_exif'))`
   - `date_from TEXT`, `date_to TEXT`, `display_label TEXT`, `note TEXT`
   - `created_at_ms INTEGER NOT NULL`, `updated_at_ms INTEGER NOT NULL`
9. **`identity_index_jobs`**, **`identity_index_job_items`**, **`identity_photo_coverage`**:
   - Tracks snapshotted job scope, pause/resume/cancel/crash `interrupted` recovery, per-photo coverage status (`analyzed`, `no_subjects`, `unsupported`, `error`), and unreadable/skipped reasons — guaranteeing exact progress counts and duplicate-SHA-256 observation/embedding reuse without running inference twice on duplicate files.
10. **`identity_action_history`**:
    - Transactional undo log storing pre-action JSON snapshots for user-initiated confirm, reject, reassign, merge, split, rename, and unlink operations.

### 5.2 Data Integrity & Migration Rules

- **Duplicate Content Reuse**: When `file_locations` B shares the verified `content_sha256` of already-analyzed `file_locations` A, copy/clone active observation definitions & embeddings cleanly without re-running ONNX inference, while keeping per-file observation IDs independent if the user later edits one location.
- **Transactional Operations**: Merge (`mergeIdentities`), Split (`splitObservationsToNewIdentity`), Reassign (`assignObservationIdentity`), and Delete (`deleteIdentityAndDerivedData`) run inside single SQLite `BEGIN IMMEDIATE` transactions with `ON DELETE CASCADE` / `ON DELETE SET NULL` preventing orphaned records.
- **Older Catalog Migration Testing**: Stage 2 will include automated migration tests opening isolated copies of representative v1, v19, and v24 catalogs and migrating cleanly to v25+.

---

## 6. People & Pets User Interface, Natural-Language Search & Life Story Design

### 6.1 Navigation & First-Run Setup (`src/renderer/src/views.ts` + `PeoplePetsPanel`)

- Add **People & Pets** tab (`id: 'people'`) in the top-level sidebar alongside `All Items`, `Photos`, `Documents`, and `Backup & Restore`.
- **Plain-language First-Run State** (zero ML jargon):
  - Headline: _"Find people and pets in your photos."_
  - Body: _"Personal Vault can group photos of the same person or pet. Your photos and recognition information stay on this computer."_
  - One primary CTA: **"Get started"** (opens explicit model setup showing exact download size `~165 MiB` or offline folder import, checksum verification progress, and separate `"Advanced details"` disclosure for model/GPU info).
  - Manual tagging & People/Pets profiles remain usable immediately even if automatic recognition is not yet enabled or is turned off.

### 6.2 People & Pets Gallery, Review & Photo Viewer Overlays

- **Clean Filter Bar** (5 views): `Everyone`, `People`, `Pets`, `Unnamed`, `Needs review` — plus quick search by name/nickname.
- **Portrait Cards**: Representative thumbnail (cropped cleanly around the subject's face/body using stored normalized `bbox`), name or _"Unnamed person / dog / cat"_, photo count, and optional age/date span (e.g., `"2019–2026"`).
- **Review Workflow**: Focused review cards with plain-language actions:
  - **"Yes, this is Dobby"** / **"This isn't Dobby"** / **"Choose another..."** / **"I'm not sure"** / **"Skip"**.
  - Safe **bulk confirm** (groups high-confidence visually consistent candidates into batches where user selects/deselects before confirming, with one-click Undo).
- **Individual Identity Management**:
  - Name, aliases/nicknames, species, birthday (`exact` / `approximate` / `year` / `unknown`), optional death date, user-defined relationships (`Daughter`, `Grandchild`, `Pet`, custom labels), preferred portrait picker, merge/split, hide, ignore unknown, disable recognition for this identity, and delete identity + derived data.
- **Media Viewer Overlays (`MediaViewerModal`)**:
  - Optional toggleable **"Show people & pets"** overlay rendering labeled boxes directly over the displayed image canvas.
  - **"Tag someone or a pet"** manual box-draw tool: maps viewport pointer coordinates accurately back to normalized `[0, 1]` EXIF-oriented image coordinates by accounting for `zoomScale`, `pan`, CSS `object-fit` letterboxing offsets, `stageSize`, and `devicePixelRatio`!

### 6.3 Natural-Language Search Integration (`photo-query-parser.ts` + `PhotoSearchCoordinator`)

Extend `interpretPhotoQuery` cleanly before visual semantic ranking:

1. **Identity & Relationship Resolution**:
   - Match exact names, normalized aliases/nicknames, and explicit user-defined relationships (`"my daughter"`, `"my grandchild"`, `"my family"` -> family-tagged identities).
   - **Ambiguity Handling**: If `"my grandchild"` matches 2 grandchildren (or `"Alex"` matches 2 people), return a structured clarification prompt (`disambiguate_identity`) letting the user pick one or _"All matching"_ — never silently picking the wrong person!
2. **Temporal, Age & Ordering Constraints**:
   - **Age clauses**: `"as a puppy"` (species `dog` + age `0–1.25y`), `"at six months old"` (`4–8m`), `"between ages one and three"`, `"when she was five"` -> converted deterministically into `[birthMin + ageFrom, birthMax + ageTo]` SQL date filters using known birthdays!
   - **Chronological ordering**: `"from oldest to newest"`, `"from his earliest photo until today"`, `"growing up"` -> sets deterministic `sortOrder: 'capture_asc'`!
   - **Per-year selection**: `"best photograph of Dobby from each year"` -> SQL grouping / quality + rating selection per calendar year!
3. **Multi-Identity & Exclusions**:
   - `"Dobby and Molly together"` -> SQL `EXISTS` for both `dobby` AND `molly` on the same `file_location_id`!
   - `"Dobby without other dogs"` -> SQL `EXISTS (dobby)` AND `NOT EXISTS (other dog observation on photo)` + **honest coverage disclosure banner** when some photos in the catalog haven't been analyzed yet!
4. **Combined Identity + Visual Semantic Search**:
   - `"Dobby playing in the snow"`, `"Alexandria holding Dobby"` -> Deterministic SQL filters narrow to confirmed/matched photos of Dobby (or Alexandria + Dobby) **first**, and CLIP visual ranking ranks strictly within that exact candidate set (never truncating confirmed identity matches behind global CLIP `topK`!).
   - Provide conventional toolbar filter chips (`Person/Pet`, `Age range`, `Confirmed only`, `Sort order`) alongside natural language.

### 6.4 Life Story Timelines & Watch Them Grow

Inside each Identity's detail view:

- **Timeline Modes**: `Earliest to latest`, `Latest to earliest`, `By year`, `By month`, `By age` (using exact or approximate age badges like `"6 months old"`, `"~2 years old"`), plus a separate `"Date unknown"` section so undated/scanned photos are never hidden or mixed misleadingly into dated chronology.
- **Filter Views**: `All photos`, `Confirmed only`, `Needs review`, plus inline date-correction modal.
- **Watch Them Grow & Then-and-Now**:
  - Selects 1 representative photo per `monthly` or `yearly` interval by scoring `confirmed` status, `quality_score` (sharpness/exposure), subject bbox area (visibility), burst/time-gap deduplication (`>= N` hours/days apart), and pose consistency where landmarks exist.
  - Renders side-by-side **Then & Now** comparison and an accessible **Chronological Slideshow** (keyboard Space/Left/Right/Escape), designed cleanly for future optional video export with date/age captions.
  - Displays honest timeline gap notices (e.g., _"No dated photos between March 2022 and November 2022"_).

---

## 7. Privacy, Security & Threat Model

1. **100% Local Processing**: Zero outbound network calls after explicit checksum-verified model installation. No photos, crops, embeddings, names, birthdays, or relationship graphs ever leave the device.
2. **Sensitive Biometric Data Protection**:
   - Human face embeddings and identity tables reside strictly inside the app-owned SQLite catalog (`<userData>/vault-catalog.db`) and derived portrait thumbnails inside `<userData>/people-portraits/` (excluded from source roots and vault, validated against symlink/junction redirection).
   - **Log Redaction**: `startup.log`, coordinator errors, and IPC validation logs never include personal names, aliases, birthdays, relationship labels, or raw embedding vectors.
   - **Reversible Opt-Out & Full Purge**: Users can disable automatic analysis (pausing background jobs and keeping manual tags) OR choose _"Delete all People & Pets data"_ (transactional SQLite wipe of all `identity_*` tables + removal of portrait cache and recognition models, without touching original files or vault copies).
3. **Path & Image Safety**:
   - Reuses Stage 2B/6B/PR #29 canonical path containment (`assertSourcePathAllowed` with `realpathSync` + Windows 8.3 short-path canonicalization + symlink/junction rejection) inside background workers.
   - Stage 3/4/8 verification will explicitly test Windows 8.3 short-path aliases, junctions, symbolic links, malformed images, and unauthorized paths.

---

## 8. Performance, Worker Coordination & Backup/Restore Plan

### 8.1 Bounded Background Execution & Job Coordination

- **Shared `AppWorkerBudget(3)`**: Recognition workers run at low background priority (`1` active recognition worker max), automatically pausing/yielding when interactive thumbnail decoding, photo search, vault import, or backup snapshot capture runs.
- **Incremental, Resumable & Crash-Safe**:
  - Snapshotted `identity_index_jobs` + `identity_index_job_items` support pause, resume, cancel, checkpointing every batch, startup `interrupted` recovery, and automatic queueing on newly scanned photos (after explicit opt-in) mirroring `AutoMetadataExtractionScheduler`.
  - **Duplicate SHA-256 Reuse**: Identical file content across multiple paths runs inference once and reuses verified embeddings.
  - **Session Unloading**: Unload ONNX sessions when idle (`30s`) to keep steady-state RAM low on laptops.

### 8.2 Backup & Restore Integration

- **What Is Backed Up (via SQLite Snapshot + `AnnotationJournal`)**:
  - Because `identities`, `identity_aliases`, `identity_relationships`, `identity_observations` (bounding boxes & confirmed/rejected states), `identity_references`, `photo_user_date_annotations`, and `identity_observation_rejections` live in SQLite (and user mutations are mirrored to `AnnotationJournal`), `BackupEngine` preserves 100% of user curation automatically!
  - **Backup Size Optimization**: Derived `identity_embeddings` blobs (~512 B for SFace, ~1.5 KB for DINOv2 per face/pet — only ~8 MB per 10,000 subjects, or even smaller if regenerated) can either be kept for instant search on identical model versions or marked regenerable; keeping `identity_embeddings` small (or compacting stale/inactive embedding rows before snapshot) avoids bloating backups while preserving instant offline restore when model files are re-provisioned.
- **Cross-Computer / Model-Mismatch Recovery**:
  - If restored onto a machine where recognition models aren't installed yet (or a newer model version is installed), all confirmed identities, names, birthdays, relationships, life stories, and confirmed photo tags remain **100% usable immediately**; background suggestion matching cleanly displays _"Install People & Pets models to resume automatic matching"_ without losing any user work.

---

## 9. Measurable Acceptance Criteria & Staged Roadmap (Stages 2–9)

### 9.1 Acceptance Criteria (Evidence-Based Targets)

1. **Human Recognition (YuNet + SFace, LFW/AgeDB-calibrated)**:
   - Detection recall `>= 90%` on clear frontal/three-quarter faces (`>= 48px`); false positives on non-person scenes `<= 2%`.
   - Auto-matched identification precision `>= 98%` (`FAR <= 1%`); top-1 + review recall `>= 90%` on cross-age portraits.
2. **Pet Recognition (RT-DETR + DINOv2, evaluated separately)**:
   - Detection recall `>= 90%` on clear dogs/cats (`>= 64px` bounding box); multi-animal separation `>= 90%`; false positives on empty scenes `<= 2%`.
   - Auto-matched identification precision `>= 95%` (`FAR <= 2%`) on same-breed lookalike evaluation sets; uncertain matches cleanly routed to `needs_review`; unknown animals false-accepted `<= 5%`.
   - **Dobby Acceptance Gate**: Explicitly requires evaluation on separately authorized photos of Dobby, Molly, and Charlotte across puppyhood and adulthood before claiming reliable cross-age identification for Dobby.
3. **Performance & Stability**:
   - Parent/main event-loop p95 delay `< 100 ms` during background indexing; renderer frame interval p95 `<= 33 ms`.
   - DirectML throughput `>= 8 photos/sec` (pet) and `>= 40 photos/sec` (human) on RTX 4070 Ti; CPU fallback stable without OOM across `>= 10,000`-photo catalogs.
   - `100%` bitwise source file invariance across all indexing, cropping, and backup tests.

### 9.2 Stage 2–9 Implementation Plan

| Stage                                             | Scope                                                                                                                                                                                                                                             | Key Exit Gate                                                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Stage 2 — Identity Foundation**                 | Migration 25+, `IdentityRepository`, CRUD for identities/aliases/birthdays/relationships, manual region tagging in `MediaViewerModal`, preferred portrait crops, People & Pets gallery foundation, undo history, migration tests from v1/v19/v24. | Manual tagging, birthdays, relationships, and persistence survive restart & migrations with 0 runtime errors. |
| **Stage 3 — Automatic Human Recognition**         | Explicit model setup (`YuNet` + `SFace`), `FacePipeline` in bounded worker, clustering of unnamed faces, review workflow (`Yes/No/Choose/Skip`), persistent rejections, pause/resume/cancel/crash recovery, duplicate SHA-256 reuse.              | Real-Electron verification + accuracy benchmark passes precision/FAR/throughput gates.                        |
| **Stage 4 — Automatic Pet Recognition**           | `RT-DETR` + `DINOv2` (evaluate `dinov2-small` vs `dinov2-base` + head/body weighting), multi-animal bounding regions, extensible species registry + optional OWL-ViT adapter plan, same-breed lookalike evaluation.                               | Multi-dog/cat photos yield separate selectable boxes; pet accuracy & FAR gates pass.                          |
| **Stage 5 — Age-Aware Recognition**               | Stratified age-bucket reference bank, soft age-proximity weighting, pre-birth guard, user date correction annotations, incremental recalculation after merge/split/reject, anti-drift tests.                                                      | Cross-age matching improves over single-centroid baseline without pre-birth auto-ID leaks.                    |
| **Stage 6 — Search Integration**                  | Extend `photo-query-parser.ts` + `PhotoSearchCoordinator` + `photo-filter-sql.ts` for names, aliases, relationships, ambiguity clarification, ages, `"together"`, `"without other dogs"`, chronological sort, and hybrid identity+CLIP ranking.   | All 15 natural-language query patterns + conventional filters pass deterministic & Electron E2E tests.        |
| **Stage 7 — Life Story**                          | Earliest/latest/year/month/age timeline views, unknown-date separation, Watch Them Grow quality/burst selector, Then & Now comparison, keyboard-accessible slideshow, timeline gap disclosures.                                                   | Timeline accuracy, slideshow accessibility, and Watch Them Grow selection tests pass.                         |
| **Stage 8 — Reliability, Recovery & Security**    | Backup/restore round-trip (incl. missing/mismatched models), 50k-catalog scale test, Windows short-path/junction/malformed-image security tests, log redaction audit, accessibility audit, packaging (`asarUnpack`).                              | Isolated backup/restore round-trip preserves all user identity work; security & scale gates pass.             |
| **Stage 9 — Independent Acceptance & Test Build** | Independent code & accuracy review, regression across all prior Electron verification suites, isolated `Personal Vault TEST` build on `D:\workspace\pv-test-env` (or dedicated test checkout) with commit SHA & test steps for Ron.               | Ron's explicit acceptance before any merge to `main` or production release.                                   |

---

## 10. Technical Risks, Limitations & Mitigations

1. **Cross-Age Pet Identification Risk**: Puppy-to-adult coat color, ear carriage, and proportions change substantially in dogs, and no permissively licensed longitudinal pet-reID model exists today with Dobby-like puppy-to-adult accuracy guarantees. **Mitigation**: Stratified age-bucket confirmed references + conservative auto-match margins + fast `"Needs review"` workflow + adapter-swappable `PetEmbedderAdapter` + explicit testing with authorized Dobby/Molly/Charlotte photos in Stage 4/5/9.
2. **Whole-Body Background Bias in DINOv2**: Background grass/carpet inside COCO boxes can inflate or deflate similarity. **Mitigation**: Tighter crop + foreground/center-weighted patch pooling evaluation in Stage 4, plus multi-reference diversity.
3. **DirectML Driver Variability Across Windows Systems**: RTX 4070 Ti runs DirectML smoothly (`7.6×` faster for pets), whereas older GPUs or headless VMs may hit DirectML operator fallbacks. **Mitigation**: Automatic session-level fallback to `cpu` and an explicit Advanced Settings toggle.
4. **COCO Detector Species Coverage**: RT-DETR detects dogs, cats, birds, horses, sheep, cows, and bears, but not rabbits natively. **Mitigation**: Immediate manual tagging + DINOv2 embedding for any species, plus optional on-demand Apache-2.0 open-vocabulary detector (`Xenova/owlvit-base-patch32`) in Stage 4+.
5. **Memory Budget Under Concurrent Jobs**: Loading all 4 recognition models + CLIP + BGE simultaneously would exceed budget. **Mitigation**: Enforce `AppWorkerBudget(3)` (`<= 1` recognition worker), sequential stage execution (human pass then pet pass, or single-model-pair active), and automatic idle ONNX session unloading.
