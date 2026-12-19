# Personal Vault — People & Pets: Stage 5 Architecture, Benchmark Plan & Remaining Roadmap

**Status:** Design & planning complete; **implementation deferred until Ron approves Stage 4C usability review**.  
**Baseline:** Branch `feat/people-and-pets` (PR `#30`), commit `a61a677` (Stage 4C — Consumer Experience & Usability Redesign).  
**Related:** [Stage 1 Architecture Plan](people-and-pets-stage-1-plan.md) · [Consumer Experience Guidelines](consumer-experience-guidelines.md) · [HANDOFF.md](../HANDOFF.md)

---

## 1. Engineering Assessment of the Existing Recognition Pipeline (`a61a677`)

### 1.1 What Is Already Built & Verified

| Component                       | Current Implementation                                                                                                                                                                                                                           | Strength                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Human Detection & Embedding** | `YuNet` (`2023mar`, MIT, `640px`) + Umeyama 5-point `112×112` alignment + `SFace` (`2021dec`, Apache-2.0, `128-d` L2-normalized) in `src/main/services/people/human-adapter.ts`                                                                  | Fast (`~15 ms/photo` DML, `~31–45 ms/photo` CPU), strong cross-age adult baseline (Einstein 1921 → 1947 at `0.664`, 1921 → 1951 at `0.432`).                        |
| **Pet Detection & Embedding**   | `RT-DETR R50vd` (quantized, Apache-2.0, COCO animal classes prioritizing `dog`/`cat`) + `DINOv2 ViT-S/14` (Apache-2.0, tight crop, `center_patch_cls` 50% CLS + 50% center 8×8 patch grid, `384-d`) in `src/main/services/people/pet-adapter.ts` | Multi-animal separation works (`golden_unknown_two_dogs` both detected at `0.96`). Conservative auto-matching prevents Bo/Sunny cross-assignment.                   |
| **Reference Bank Schema**       | `identity_references` stores `(observation_id, identity_id, age_bucket, age_at_photo_years)` computed by `computeAgeBucket` (`src/main/services/people/math.ts`), synced on confirm and birthday update                                          | Already separates life stages (`0_3m`, `3_6m`, `6_12m`, `1_2y`, `2_5y`, `5_9y`, `9y_plus` for pets; `0_1y` through `75y_plus` for humans; `undated` & `pre_birth`). |
| **Matching Core Parity**        | `src/shared/people/matching-core.mjs` + `src/shared/people/recognition-thresholds.json` shared identically by `clustering.ts` and `spikes/people-pets-eval/run-electron-spike.mjs`                                                               | Guarantees zero drift between app behavior and benchmark evaluation.                                                                                                |
| **Conservative State Machine**  | `confirmed`, `auto_matched`, `needs_review`, `unknown`, plus persistent `(observation_id, identity_id)` rejections in `identity_observation_rejections`                                                                                          | `auto_matched` observations never auto-promote to trusted references; user rejections survive restarts and rescans.                                                 |
| **Execution & Worker Safety**   | `AppWorkerBudget(3)` (`≤ 1` active recognition worker), DirectML with automatic CPU fallback, idle session release, SHA-256 duplicate reuse                                                                                                      | Zero main-thread blocking (`parentLoopDelayP95 ≈ 16 ms` in Stage 1 eval).                                                                                           |

### 1.2 Concrete Gaps & Defects Found During Code Review

1. **Flat max-similarity matching ignores age metadata** (`src/shared/people/matching-core.mjs`): `decideObservationMatch` receives `refsByIdentity` with `ageBucket` and `captureTimeMs` fetched from SQLite, yet computes a flat `max(cosine(obs, ref))` across every confirmed reference regardless of age, date reliability, or life stage.
2. **Pre-birth guard only checks `precision === 'exact'`** (`src/shared/people/matching-core.mjs`): Approximate and year-only birthdays are ignored, and there is no clock-skew grace window (Stage 1 plan specified 2 days).
3. **N+1 SQLite query in `getObservationsPendingMatching`** (`src/main/services/people/identity-repository.ts:2634`): Calls `this.getRejectedIdentityIds(obsId)` individually for every pending observation inside `.map()`. On a 10,000-photo library with 20,000 detected subjects, this causes 20,000 SQLite round-trips per `recalculateMatchesAndClusters`.
4. **No same-photo sibling exclusion**: `decideObservationMatch` evaluates each face/pet independently without checking sibling observations sharing the same `file_location_id`. Two dogs photographed side by side (e.g., Dobby and Molly) or two grandchildren in one frame could theoretically both auto-match to the same identity.
5. **Reference vectors lack `dateReliable`, `ageAtPhotoYears`, `qualityScore`, and strict `modelId` scoping**: `getConfirmedReferenceVectors` returns `ageBucket` and `captureTimeMs`, but omits date reliability and per-reference quality, and only filters `e.model_id` when optionally requested (risking cross-model vector comparisons if an embedder is upgraded without clearing old vectors).
6. **Hardcoded `suggestionScore: 1` for unnamed clusters** (`src/main/services/people/clustering.ts:181`): Newly grouped unnamed observations record `suggestion_score = 1` instead of their actual cosine similarity to the cluster centroid.
7. **Whole-body DINOv2 sensitivity on pets**: Background grass/floor and small-in-frame subjects reduce cosine similarity (e.g., `bo_query_with_family` drops from `0.751` on lawn to `0.602` in a family scene, vs `sunny_obama` at `0.483`).
8. **Missing longitudinal cross-age pet benchmark**: Public-domain Wikimedia Commons fixtures have no puppy-to-adult sequence of the same dog, and no infant-to-adult longitudinal sequence of the same child.

---

## 2. Stage 5 — Age-Aware Identity Recognition Architecture

**Core Principle:** Visual appearance + user-confirmed references always lead. Capture dates, birthdays, and approximate ages are **supporting evidence and safety guards**, never proof of identity. Uncertain matches are **never silently merged**.

### 2.1 Stratified Multi-Reference Bank (No Single-Centroid Collapse)

- Keep `identity_references` partitioned by `(identity_id, age_bucket)` with **diversity-capped slots** (default: up to `6` confirmed references per bucket, prioritizing higher `quality_score`, distinct visual poses/backgrounds via greedy cosine-diversity selection, and reliable dates).
- **Why this matters for Dobby & grandchildren:**
  - 300 adult photos of Dobby cannot drown out 5 confirmed puppy photos (`0_3m`, `3_6m`, `6_12m`).
  - 200 teenage photos of a grandchild cannot drown out infancy (`0_1y`), toddler (`1_3y`), or elementary (`3_7y`) references.
- **Confirmed-only invariant:** Only `assignment_state = 'confirmed'` (explicit user confirmation or manual tag) can enter `identity_references`. `auto_matched` observations never self-promote.
- **Undated bucket (`undated`):** Always retained alongside dated buckets so scanned historical photos or camera photos with missing EXIF remain fully matchable purely by visual similarity.

### 2.2 Progressive Matching Across Neighboring Time Periods

Rather than a single global `max` across all years, Stage 5 evaluates each candidate identity in **three ordered passes** (all pure functions in `src/shared/people/matching-core.mjs` so benchmark parity stays exact):

1. **Temporal Anchor Weighting (only when BOTH query and reference have reliable dates AND identity has a known birthday):**
   - Compute `deltaYears = |obsAgeYears - refAgeYears|`.
   - Use **life-stage-scaled bandwidth** (dogs change dramatically in the first 12 months; children change fastest from 0–7 years; adults change slowly):
     - Pet `< 1.5y`: `tau = 0.35 years` (~4 months)
     - Pet `>= 1.5y`: `tau = 2.0 years`
     - Human `< 7y`: `tau = 1.5 years`
     - Human `7–18y`: `tau = 3.5 years`
     - Human `>= 18y`: `tau = 15.0 years`
   - Soft bounded age-proximity boost: `ageBonus = maxBoost * exp(-deltaYears / tau)` with conservative `maxBoost`:
     - Human: `0.04` (only breaks ties / lifts borderline same-stage matches toward review; cannot rescue a visually dissimilar face).
     - Pet: `0.03` (prevents a dog that merely shares a photo date from jumping past a stronger visual match).
   - **Critical safety rule:** `rawVisualScore` must still meet a minimum floor (`rawFloor`: e.g. `0.36` human / `0.72` pet) for `auto_matched`. Age proximity **never** allows a weak visual match to auto-match!
2. **Progressive Neighboring-Period Bridging (for review routing & recall across big gaps):**
   - When an observation has a reliable date between two confirmed life stages of an identity (e.g., Dobby confirmed at `3 months` and `2 years`, querying a photo at `10 months`), compute an explicit `bridgeCandidate` signal when the observation matches both neighbors above `reviewSimilarity` (or sits within a small margin of the stronger neighbor).
   - Route bridge matches to `needs_review` with a plain-language reason: `"Possible match between Dobby's puppy and adult photos"`.
   - Once the user confirms 1–2 photos from that intermediate period (`6_12m`), they enter the `6_12m` reference bucket and progressively anchor subsequent photos from that age window!
3. **Conservative Fallback When Dates Are Missing or Unreliable:**
   - When either query or reference has `dateReliable === false` (`unknown`, `unreliable_exif`, missing EXIF), `ageBonus = 0` and pre-birth guard is skipped.
   - Matching falls back cleanly to stratified visual `max` over all confirmed reference buckets, preserving full recall for scanned or undated photos.

### 2.3 Capture-Date Reliability & Birthday Guards

| Date Source                                              | `dateReliable` | Triggers Pre-Birth Guard?                | Eligible for Age Boost?                                                      |
| -------------------------------------------------------- | -------------- | ---------------------------------------- | ---------------------------------------------------------------------------- |
| User-verified exact / range / month / year               | `true`         | Yes (outside birth window + 2-day grace) | Yes (midpoint for exact/month; conservative interval overlap for year/range) |
| Reliable EXIF (`DateTimeOriginal` / `DateTimeDigitized`) | `true`         | Yes (outside birth window + 2-day grace) | Yes                                                                          |
| User-marked `unreliable_exif` with no override           | `false`        | **No**                                   | **No**                                                                       |
| Missing EXIF / filesystem `birthtime` / `mtime`          | `false`        | **No**                                   | **No**                                                                       |

- **Pre-birth conflict behavior:** Never hard-deletes or permanently hides a match. Blocks `auto_matched`, routes to `needs_review` with plain-language explanation: `"This photo's date is earlier than [Name]'s saved birthday. Check the date or who's in it."`
- **Multi-precision birthday support:** Extend `matching-core.mjs` from `exact`-only to `exact` (2-day grace), `approximate` (`windowDays` + 2-day grace), and `year` (compare against `Jan 1` of `birth_year` minus 2-day grace).

### 2.4 Lookalike Protection & Multi-Subject Constraints (Dobby vs. Molly / Charlotte)

1. **Stricter Margin Check for Lookalike Pairs:**
   - Track user-recorded negative feedback (`identity_observation_rejections` + optional pair confusion count when the user corrects `"This isn't Dobby — it's Molly"`).
   - For identities that share a species and have high confirmed cross-identity centroid similarity (e.g., `Bo` vs `Sunny` at `0.68`, or `Dobby` vs `Molly`), automatically raise the required `autoMargin` (e.g., `+0.03` to `+0.05`) and surface side-by-side comparison copy in Needs Review (`"Looks like Dobby or Molly"`).
2. **Same-Photo Sibling Exclusion:**
   - When evaluating multiple observations sharing the same `file_location_id`, prevent two distinct observations from both receiving `auto_matched` to the exact same `identity_id`.
   - If two observations in the same photo both pick the same identity (e.g., Dobby and Molly together), assign the identity to the higher-scoring observation **only if** it beats the runner-up observation by `>= autoMargin`, and route the weaker observation to `needs_review` (never silently dropping either subject).
3. **One-Click Negative Feedback & Correction:**
   - Existing `confirm`, `reject`, `reassign`, `unsure`, `unassign` stay intact.
   - Add an optional `"Looks like someone else"` / `"Swap"` affordance inside the review card when `secondCandidate` is close (e.g. Dobby vs. Molly).
   - When a user corrects a photo (e.g., rejects Dobby and confirms Molly), immediately run **incremental matching** (only `unknown` / `needs_review` / `auto_matched` observations whose top candidate was Dobby or Molly, or newly un-matched observations sharing the affected model & species — never re-analyzing the whole photo library or re-running ONNX inference!).

### 2.5 Model Upgrade Strategy (Evaluate Before Changing Defaults)

Keep current `YuNet + SFace` and `RT-DETR + DINOv2-small` as the default baseline until benchmarks prove a measurable gain that justifies download size and RAM:

| Domain         | Current Default                       | Candidate Upgrade (Evaluate in Stage 5 Spike)                                                                            | License                   | Trade-Off                                                                                                                                           |
| -------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Human Face** | `SFace` (`128-d`, `37 MiB`)           | Check permissive ONNX models only (note: ArcFace/InsightFace & AdaFace weights are **non-commercial** — remain excluded) | Apache-2.0 / MIT required | Multi-reference age buckets + progressive bridging likely yield more real-world gain on child growth than swapping SFace under license constraints. |
| **Pet Re-ID**  | `DINOv2 ViT-S/14` (`384-d`, `84 MiB`) | `onnx-community/dinov2-base-ONNX` (`768-d`, `91 MiB` INT8 or `347 MiB` FP32) + foreground/head-focused crop pooling      | Apache-2.0 (verified)     | Better fine-grained coat/ear/snout separation for Dobby vs. Molly/Charlotte; evaluate DirectML & CPU latency and RSS before switching.              |

**Migration rule:** Because `identity_embeddings` already stores `(model_id, model_commit, model_manifest_sha256, preprocessing_version, vector_dimensions)`, any future model upgrade can re-embed incrementally without touching identities, names, birthdays, relationships, or user confirmations.

### 2.6 CPU & GPU Performance + Incremental Processing

- **Fix N+1 rejections load** in `getObservationsPendingMatching` (single batched query → `Map<obsId, string[]>`).
- **Scoped incremental recalculation:** Only re-evaluate observations in the affected `subjectKind` (and affected `identityId` / `secondCandidateId` during corrections); skip untouched `confirmed` observations and skip ONNX re-inference entirely.
- **Persistent embedding reuse:** Already deduplicated by `content_sha256` + `(model_id, preprocessing_version)`.
- **Strict `modelId` scoping:** Always filter `getConfirmedReferenceVectors` and `getObservationsPendingMatching` by the active `model_id` & `preprocessing_version`.
- **Budget & responsiveness:** Keep `AppWorkerBudget(3)` (`≤ 1` active recognition worker), DirectML with automatic CPU fallback, and 30s idle session release.

---

## 3. Recognition Accuracy Baseline & Stage 5 Benchmark Plan

### 3.1 Current Measured Baseline (`D:\workspace\pv-people-pets-eval-cache\stage-1-eval-report.json`)

Measured in real Electron `45.2.3` (`Node 24.22.2`) using exact app thresholds (`src/shared/people/recognition-thresholds.json`) and shared matching core (`src/shared/people/matching-core.mjs`):

| Metric                            | Human (`YuNet + SFace`)      | Pet (`RT-DETR + DINOv2-small`, DML)             |
| --------------------------------- | ---------------------------- | ----------------------------------------------- |
| **Detection Recall / Precision**  | `100% (9/9)` / `100%`        | `100% (8/8)` / `100%`                           |
| **Auto-Precision**                | `100% (6/6)`                 | `100% (3/3)`                                    |
| **Auto-Recall (Known)**           | `100% (6/6)`                 | `60% (3/5)`                                     |
| **Top-1 + Review Recall (Known)** | `100% (6/6)`                 | `100% (5/5)`                                    |
| **False Acceptance Rate (FAR)**   | `0%`                         | `0%`                                            |
| **Unknown False Accept Rate**     | `0% (0/3)`                   | `0% (0/3)`                                      |
| **Review Workload**               | `0% (0/9)`                   | `25% (2/8)`                                     |
| **Warm Throughput (CPU / DML)**   | `22.4 img/s` (CPU)           | `0.71 img/s` (CPU) / `~11 img/s` (DML, Stage 1) |
| **EXIF Orientation 6**            | `1/1` upright (`0.9983` sim) | Verified via Sharp `.rotate()`                  |
| **Source File Preservation**      | `100%` bitwise unchanged     | `100%` bitwise unchanged                        |

**Honest limitations:**

- Public corpus is small (`20` Wikimedia Commons photos + `2` derived edge cases) — sufficient for engineering parity and smoke calibration, **not** population-level statistical guarantees.
- No longitudinal puppy-to-adult dog sequence (Dobby) or infant-to-adult grandchild sequence exists in the public corpus yet.

### 3.2 Stage 5 Evaluation Dataset & Protocol

To measure Stage 5 honestly without overfitting or contaminating production data:

1. **Public / Automated Suite (CI & regression):**
   - Keep existing 20 Wikimedia Commons fixtures as the deterministic parity baseline (zero network required once cached).
   - Add **synthetic temporal & conflict fixtures** testing:
     - Multi-bucket reference retention (300 adult vectors cannot evict 2 puppy/infant vectors).
     - Pre-birth guards across `exact`, `approximate`, and `year` birthdays (+ 2-day grace window).
     - Unreliable/missing dates safely disabling age boost and pre-birth guards.
     - Same-photo sibling exclusion (two observations in one frame competing for one identity).
     - Lookalike margin bump after repeated user corrections.
     - Incremental recalculation cost & zero ONNX re-runs.
2. **Authorized Longitudinal Evaluation Pack (Separate Isolated Folder — Required Before Claiming Dobby Accuracy):**
   - With Ron's explicit authorization, copy a **disposable** subset into an isolated eval directory (never read production folders directly):
     - **Reference split** (strictly separated from evaluation, e.g. `2–3` clear photos per life stage: `<3m`, `3–6m`, `6–12m`, `1–2y`, `2+y`).
     - **Evaluation split** (held-out photos across angles, lighting, indoor/outdoor, group scenes, plus similar-looking dogs Molly & Charlotte and unknown dogs).
     - Optional grandchild split (`0–1y`, `1–3y`, `3–7y`, `7–13y`, `13+y`).
   - Report per-stage **Auto-Precision (target ≥ 98% human, ≥ 95% pet)**, **FAR (target ≤ 1% human, ≤ 2% pet)**, **Auto-Recall**, **Top-1 + Review Recall (target ≥ 90%)**, **Review Workload**, and **Confusion Matrix** for `Dobby vs Molly vs Charlotte`.

---

## 4. Recommended Implementation Sequence for Stages 5–9

| Order | Stage                                                    | Key Deliverables                                                                                                                                                                                                                                                                                                                                                                                                               | Dependencies                                                   | Exit Gate                                                                                                                        |
| ----- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **1** | **Stage 5 — Age-Aware Identity Recognition**             | Batched rejection load + `modelId` scoping; `ageBucket`/`dateReliable`/`qualityScore` in `matching-core.mjs`; diversity-capped per-bucket reference bank; progressive bridging & soft life-stage age boost; `exact`/`approximate`/`year` pre-birth guards + 2-day grace; same-photo sibling exclusion; lookalike margin adaptation; optional `dinov2-base` spike comparison.                                                   | Ron's Stage 4C approval                                        | Synthetic + Wikimedia parity + (if provided) authorized Dobby/Molly/Charlotte eval pass FAR/precision gates without regressions. |
| **2** | **Stage 6 — Natural-Language & Unified Identity Search** | Extend `photo-query-parser.ts`, `photo-filter-sql.ts`, and `PhotoSearchCoordinator` for identity names/aliases/relationships, ambiguity clarification (`disambiguate_identity`), age clauses (`"puppy"`, `"6 months to 1 year"`), multi-identity (`"Dobby and Molly together"`), exclusions (`"without other dogs"` + coverage notice), chronological sort (`"earliest to latest"`), and hybrid identity-first + CLIP ranking. | Stage 5 accurate age buckets & `effective_date` reliability    | All target NL queries + conventional filter chips pass unit & real-Electron E2E tests.                                           |
| **3** | **Stage 7 — Life Story & Watch Them Grow**               | Identity chronological galleries (`Earliest to latest`, `Latest to earliest`, `By year`, `By month`, `By age`), explicit `Date unknown` section, gap notices, quality/burst-deduplicated milestone selector, side-by-side **Then & Now**, keyboard-accessible **Slideshow**.                                                                                                                                                   | Stage 5 date reliability & Stage 6 chronological query support | Timeline ordering, unknown-date honesty, accessibility, and slideshow keyboard tests pass.                                       |
| **4** | **Stage 8 — Data Protection & Scalability**              | Verify backup/restore round-trip of all identities, aliases, relationships, user dates, rejections & confirmed tags (incl. missing/mismatched models); large-library (50k) recognition + matching performance pass; background job recovery & DB migration safety (v1/v19/v24 → current); Windows short-path/junction security & log redaction audit.                                                                          | Stages 5–7 schema & features stabilized                        | Isolated backup/restore round-trip + 50k scale + security checks pass.                                                           |
| **5** | **Stage 9 — Final Audit & Release Readiness**            | Full independent engineering + consumer usability review across all screens, full Electron verification suite, isolated `Personal Vault TEST` acceptance build for Ron, explicit sign-off before PR merge / production release.                                                                                                                                                                                                | Stages 5–8 complete                                            | Ron's explicit approval.                                                                                                         |

**Why this order is optimal:** Stages 6 and 7 both depend directly on Stage 5's `dateReliable` semantics, multi-precision birthday math, and clean chronological/age-bucket queries. Building Stage 5 cleanly first avoids reworking SQL filters and timeline UI later. Stage 8 validates the finalized schema and backup/restore payload once rather than migrating backups twice.
