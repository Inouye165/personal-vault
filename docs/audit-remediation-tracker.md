# Personal Vault — Comprehensive Audit Remediation Tracker

Baseline verified `origin/main`: `83974f93a008d1a6cd0b7421eb4b571048499de1` (`v0.1.4`, PR `#36`).
Active branch for Batch 2: `fix/audit-batch2-search-correctness` (isolated checkout `D:\workspace\pv-audit-batch2`; `D:\organizer` left strictly read-only).
Batch 1 (`fix/audit-batch1-data-integrity-recovery`) is tracked independently on PR `#37` (HEAD `f0644038db9eb7ea47774220323c6faad87c8881`) and is not duplicated on this branch.

## Five-Batch Remediation Plan

| Batch | Scope                                                                            | Status        |
| ----- | -------------------------------------------------------------------------------- | ------------- |
| 1     | Data integrity, backup reliability, recovery safety, updater/shutdown safety     | PR `#37` open |
| **2** | **Video metadata, search correctness, People & Pets search, pagination, status** | **In review** |
| 3     | First-time setup, activity visibility, error recovery, general consumer UX       | Deferred      |
| 4     | Performance, background processing, search acceleration, cloud efficiency        | Deferred      |
| 5     | Production-readiness acceptance, packaged Windows, live USB/Drive with approval  | Deferred      |

## Batch 2 — Verified Findings, Root Causes & Corrections

### B1 — Video Duration & Metadata Resolution Policy

- **Reproduced defect (RED before fix)**: Videos with valid current `video_media_metadata.duration_ms` (e.g. `600,000 ms`) returned zero matches for `"Videos longer than five minutes"` when separate `video_integrity_reports` rows did not exist.
- **Root cause**: `VideoVisualIndexService` relied solely on `video_integrity_reports.duration_ms` instead of a unified current-metadata policy across `video_media_metadata` and `video_integrity_reports`.
- **Correction**:
  - Added shared `src/main/services/video/video-metadata-policy.ts` (`VIDEO_MATCH_SQL`, `CURRENT_VIR_JOIN_SQL`, `CURRENT_VMM_JOIN_SQL`, `EFFECTIVE_DURATION_MS_SQL`, `resolveEffectiveVideoDuration`, `classifyVideoInspectionState`, `normalizeVideoContainerFormat`, `SQLITE_ID_CHUNK_SIZE = 500`, `chunkIds`).
  - Uses current `video_integrity_reports` when bound to the current payload, falling back deterministically to current `video_media_metadata`; preserves unknown values when evidence is absent; distinguishes unavailable inspection from verified healthy/damaged states; and handles strict/inclusive/exact/between duration queries (`longer than`, `shorter than`, `exactly`, `at least`, `at most`, combined duration + date/identity/scene).
- **Evidence**: `tests/main/audit-batch2-video-metadata-and-staleness.test.ts` (5/5 PASS).

### B2 — Stale Metadata, File Replacement & Schema Migration 33

- **Reproduced defect (RED before fix)**: Replacing a 10-minute video with a 2-second video at the same catalog location changed the content hash and current metadata, yet duration searches still returned the old 10-minute result.
- **Root cause**: `video_media_metadata`, `video_integrity_reports`, and `video_recovery_records` lacked complete current `(content_sha256, discovery_observation_id)` binding, and derived consumers/thumbnails did not key on current content revision.
- **Correction**:
  - **Migration 33 (`CURRENT_SCHEMA_VERSION = 33`)** in `src/main/services/catalog/migrations.ts`: rebuilds `video_media_metadata` with `content_sha256`, `capture_date_ms`, `capture_calendar_date`, `capture_date_source`; adds hash/observation columns to `video_integrity_reports` and `video_recovery_records` (idempotently gated with `ho.hashed_at_ms <= ...` and no prior inactive observation mis-binding); and adds 9 search/hash indexes.
  - Updated `src/main/services/catalog/database.ts` (`upsertVideoMetaStmt`, `recordHashObservationsBatch` deletes stale `video_media_metadata` on hash mismatch, `reclassifyLocationAsVideoInPlace`, chunked `getFileLocationsByIds`).
  - Updated `src/main/services/video/ffmpeg-manager.ts` to extract `captureDateMs`/`captureCalendarDate`/`captureDateSource` with strict UTC calendar-date validation (rejects e.g. `2024-02-31`).
  - Updated `src/main/services/video/video-recovery-service.ts` to reject stale integrity reports, avoid clobbering current reports on transient `source_and_vault_unavailable`, fail closed on `NULL`/mismatched hash in `ensureDerivedCopyAvailable`, and preserve historical recovery rows while exposing `matchesCurrentFile`.
  - Updated `src/main/services/video/coordinator.ts` (`sha256:<expectedSha256>` temp-copy key) and `VideoThumbnail.tsx` + all 4 callers (`CollectionsPanel.tsx`, `FavoritesPanel.tsx`, `PhotosPanel.tsx`, `HomeRecentMediaGrid.tsx`) to pass `contentRevision`.
  - Removed manual-label carve-out on `content_sha256 != ?` in `video-identity-service.ts` and guarded `indexPendingVideos` `DO UPDATE` fallbacks in `video-visual-index-service.ts`.
  - Bound `photo-filter-sql.ts` and `home/memories.ts` to current hash/observation identity; returned `needsHashJoin` from `buildPhotoFilterClauses` so `CatalogDatabase.queryFileLocations` and `getVisualLibraryMediaCounts` always join `hash_observations h` when subject/identity/collection/hash filters reference `h.sha256` (caught during full `npm test` regression pass).
- **Evidence**: `tests/main/audit-batch2-video-metadata-and-staleness.test.ts` (Migration 32 -> 33, idempotency, rescan/rehash staleness, historical recovery preservation), `tests/main/video-identity-lifecycle.test.ts`, `tests/main/video-doc-visual-backup-restore.test.ts`, `tests/main/people-naming-learning.test.ts` (7/7), `tests/main/photo-metadata-ipc.test.ts` (3/3).

### B3 — People & Pets Search: Filter Before Limiting

- **Reproduced defect (RED before fix)**: `"Videos of Dobby longer than five minutes"` returned `0` matches with `limit: 1` and `1` valid match with `limit: 20` because identity candidates were truncated before mandatory constraints ran.
- **Root cause**: `searchVideosByIdentity` applied limits prior to duration, date, scene, co-occurrence, species exclusion, and age constraints.
- **Correction**:
  - Updated `src/main/services/video/video-identity-service.ts`: added `loadVisibleIdentities` (eliminates N+1), NFKC normalization, direct `identityIds`/`excludeIdentityIds` (resolving `display_name` from `identities` rather than leaking raw UUIDs into `matchReason`), chunked SQL-first `searchVideosByIdentity` with `applyLimit: false` for constrained searches, `year` filter checking `vmm.capture_calendar_date`, and hidden/ignored/merged guards on species-only queries.
  - Updated `src/main/services/video/video-visual-index-service.ts`: negative-only queries, `without rabbits?` / `other rabbits?` lookahead fix, fail-closed unresolved `without <unknown>`, puppy age strictly `< 12 months` using local calendar parsing, `species === 'dog'`, and genuine embedded `capture_date_ms` (never fabricating from `filesystem_mtime_ms`).
- **Evidence**: `tests/main/audit-batch2-search-completeness-and-identity.test.ts` (5/5 PASS; covers all 10 synthetic queries across Dobby, Molly, Charlotte, Pumpkin, Ron, Trisha, plus UUID-free `matchReason` assertion) and `tests/main/video-search-constraints.test.ts` (4/4 PASS).

### B4 — Video & Document Visual Search Pagination & Counts

- **Correction**:
  - `src/renderer/src/components/VideoSearchSection.tsx`: query-tagged state, `PAGE_SIZE = 12`, `Show more videos`, `Showing X of Y`, deduplication, inline `Cancel` button + calm `role="status"` notice + `Search again`, `Retry`, `dateBasisNotice`, `!modelReady` & unindexed notices, focus restoration/transfer, and narrow-width wrapping.
  - `src/renderer/src/components/DocVisualSearchSection.tsx`: query-tagged state, `offset`/`totalCount`/`hasMore` + `Show more`, `matchedIds` in status, `Retry`, `role="status"`, append-focus, narrow-width wrapping.
  - `src/shared/validation/video-doc-visual-schemas.ts`, `src/main/services/catalog/document-visual-repository.ts`, `src/main/services/documents/visual-search-coordinator.ts`, `src/main/ipc/video-doc-visual-handlers.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`: strict Zod contracts (`offset` up to `100_000`, `totalCount`, `hasMore`, `matchesCurrentFile`, `requestId`), cooperative `AbortController` map + `VIDEO_CANCEL_OPERATION`.
- **Evidence**: `tests/renderer/audit-batch2-video-and-unified-search-ui.test.tsx` (3/3 PASS) and `tests/renderer/unified-search-visual-and-video.test.tsx` (3/3 PASS).

### B5 — Unified Search Correctness & Cross-Source Isolation

- **Correction**:
  - `src/shared/validation/ipc-schemas.ts` & `src/main/services/unified-search/unified-search-coordinator.ts`: added `ownerSurface` (default `'photos-tab'`) and `onlyIfStructuredOrSubject` on `MetadataAwarePhotoSearchRequestSchema`.
  - `src/main/services/search/photo-search-coordinator.ts`: forwards `ownerSurface`, fails closed on `invalidDate` (`noSubjectResults = true`), supports `onlyIfStructuredOrSubject` early return, and adds offline filename fallback (`Path A0`).
  - `src/main/services/semantic/search-worker.ts`: scopes `stale_count`/`unindexed_count` to `f.media_kind = 'photo'`.
  - `src/renderer/src/hooks/useUnifiedSearch.ts` & `UnifiedSearchPanel.tsx`: serial `onlyIfStructuredOrSubject` probe, preserves `matchedSubjects` without overwriting, stops bumping shared `queryGenRef` on filter/disambiguation updates, guards `headingExactTotal` so unshown pages are not miscounted, preserves healthy sources when one fails, calm tab-switch/search cancellation notices (`role="status"`), focus restoration (`restoreFocusTo` + Details trigger ref), and `returnTab` propagation in `App.tsx`.
  - `src/renderer/src/hooks/useDocuments.ts` & `DocumentsPanel.tsx`: re-runs semantic search on filename/extension change & index completion, calm `docSearchCancelled` + `Search again`, and unindexed/stale coverage messaging on zero matches.
- **Evidence**: `tests/renderer/unified-search.test.tsx` (12/12), `tests/renderer/documents-ui.test.tsx` (15/15), `tests/main/stage6-nl-search.test.ts` (6/6).

### B6 — Date, Filename & Search Language Correctness

- **Correction**:
  - `src/main/services/search/photo-query-parser.ts`: added `invalidDate?: boolean`, `maskFilenameTokens` (fixes `St.Louis`-style names), `before|after|since` ISO & Month+Year, DMY `"6 June 2025"`, and Unicode lookarounds.
  - `src/main/services/people/subject-search.ts`: Unicode property escapes (`\p{L}\p{N}`, `giu`) and negative-only subject queries when `residual.trim().length > 0`.
  - `src/main/services/people/identity-repository.ts`: NFKC + escaped `LIKE` in `listIdentities`.
  - `src/main/services/video/video-visual-index-service.ts`: strict/inclusive/exact/between duration parsing, `maskFilenameTokens`, `before|after|since` ISO/year, genuine embedded capture-date requirement for puppy age (never silent `mtimeMs` substitution).
- **Evidence**: `tests/main/photo-query-parser.test.ts` (9/9), `tests/main/audit-batch2-search-completeness-and-identity.test.ts` (5/5), `tests/main/video-search-constraints.test.ts` (4/4).

### B7 — Search Status, Cancellation & Error Recovery

- Plain-language distinction between empty results, in-progress search, preparing/unindexed files, cancelled search (`role="status"` + `Search again`), additional pages available, unavailable optional models, failed single source without hiding healthy sources, and incomplete index coverage across `VideoSearchSection.tsx`, `DocVisualSearchSection.tsx`, `UnifiedSearchPanel.tsx`, and `DocumentsPanel.tsx`.

### B8 — Performance & Responsiveness Safeguards

- Structured SQL filters run before embedding blob retrieval (`scanKeyframesForCandidates` uses bounded `.all()` batches of `100`, closing the statement before `await setImmediate`, checking `signal.aborted` after every chunk including the final chunk).
- Parameterized ID chunking (`SQLITE_ID_CHUNK_SIZE = 500`) avoids SQLite parameter limits; eliminated N+1 identity lookups.
- Cooperative cancellation via `AbortController` map and `VIDEO_CANCEL_OPERATION` IPC.
- **Reproducible benchmark**: `scripts/benchmark-search-performance.mjs` + opt-in `tests/main/search-performance-benchmark.test.ts` (hash/obs-bound `video_integrity_reports`, exact `totalCount` assertions).
- **Measured comparison** (baseline unmodified `83974f93` vs Batch 2, identical synthetic fixtures):

| Keyframes (Videos) | Workload                             | Baseline p50 / p95 / max (ms) | Batch 2 p50 / p95 / max (ms) | Heap Used (MB)   | Event-Loop p50 / p95 / max (ms) |
| ------------------ | ------------------------------------ | ----------------------------- | ---------------------------- | ---------------- | ------------------------------- |
| 3,000 (500)        | Metadata-only                        | 0.47 / 1.82 / 1.82            | 1.92 / 5.61 / 5.61           | 60.8 → 51.5      | 7.39 / 12.83 / 15.75            |
| 3,000 (500)        | Filtered embedding (5% = 25 videos)  | 16.27 / 25.54 / 25.54         | **2.93 / 13.33 / 13.33**     | —                | —                               |
| 3,000 (500)        | Full embedding (500 videos)          | 26.24 / 39.10 / 39.10         | 25.12 / 37.63 / 37.63        | —                | —                               |
| 15,000 (2,500)     | Metadata-only                        | 1.91 / 3.04 / 3.04            | 3.47 / 5.32 / 5.32           | 113.6 → 90.6     | 7.07 / 12.35 / 20.19            |
| 15,000 (2,500)     | Filtered embedding (5% = 125 videos) | 98.90 / 122.65 / 122.65       | **7.10 / 13.31 / 13.31**     | —                | —                               |
| 15,000 (2,500)     | Full embedding (2,500 videos)        | 154.59 / 166.97 / 166.97      | **134.95 / 154.40 / 154.40** | —                | —                               |
| 30,000 (5,000)     | Metadata-only                        | 3.31 / 5.00 / 5.00            | 8.15 / 13.91 / 13.91         | **146.1 → 88.9** | 7.22 / 14.87 / 29.31            |
| 30,000 (5,000)     | Filtered embedding (5% = 250 videos) | 195.08 / 247.79 / 247.79      | **16.28 / 22.61 / 22.61**    | —                | —                               |
| 30,000 (5,000)     | Full embedding (5,000 videos)        | 302.98 / 349.88 / 349.88      | **249.21 / 329.30 / 329.30** | —                | —                               |

_Note_: Baseline JSON (`temp/search-bench-baseline-83974f93.json`) recorded `0` for `eventLoopDelayMs` because baseline instrumentation did not enable `monitorEventLoopDelay` during the run. Filtered embedding search achieved **5.6× / 13.9× / 12.0× p50 speedups**, and 30k full scan heap dropped **39%** (`146.1 → 88.9 MB`). Small metadata-only latency increase (`3.31 → 8.15 ms` at 30k) comes from hash-bound joins and `EFFECTIVE_DURATION_MS_SQL` fallback and is logged for Batch 4.

### B9 — Permanent Regression Suites

- `tests/main/audit-batch2-video-metadata-and-staleness.test.ts` (5 tests)
- `tests/main/audit-batch2-search-completeness-and-identity.test.ts` (5 tests)
- `tests/main/audit-batch2-search-performance-cancellation.test.ts` (3 tests)
- `tests/renderer/audit-batch2-video-and-unified-search-ui.test.tsx` (3 tests)
- Opt-in benchmark: `tests/main/search-performance-benchmark.test.ts` + `scripts/benchmark-search-performance.mjs`
- Full `npm test` run: **272 passed | 7 skipped (279 files), 2,873 passed | 30 skipped (2,903 tests), 0 failed**.

## Independent Review History

- **Reviewer B** (Video metadata, observation identity, Migration 33, staleness, recovery): Initial `FAIL` (4H/6M) → all fixed → Re-check **`PASS WITH NOTES`** (`0C/0H/0M`).
- **Reviewer C** (Search completeness, identity constraints, pagination, ranking, counts, stale results): Initial `FAIL` (5H/6M) → all fixed → Re-check **`PASS WITH NOTES`** (`0C/0H/1M` UUID in `matchReason` fixed) → Targeted re-check closed UUID, final-chunk abort, `headingExactTotal`, and `needsHashJoin` and caught 1M `excludeRabbits` silent drop (`"Dobby without rabbits"` / `"Pumpkin without other rabbits"`), now fixed and regression-tested (**`0C/0H/0M`**).
- **Reviewer D** (Performance, Electron responsiveness, UX, packaged acceptance): Initial `FAIL` (3H/6M, incl. benchmark `insertVir` missing `content_sha256`!) → all fixed → Re-check **`PASS WITH NOTES`** (`0C/0H/0M`).

## Deferred Low Notes & Future Batch Assignments

### Batch 3 — Consumer UX & Simplicity

- Inline search cancellation control inside `DocVisualSearchSection.tsx`.
- Replace raw `err.message` exposure at `useUnifiedSearch.ts:1795` with plain-language messaging.
- Duplicate `displayName` disambiguation messaging in `video-identity-service.ts` (currently picks first matching profile).
- Surface explicit `durationSource` indicator when duration derives from `partial_recovery`.

### Batch 4 — Performance, Resource Management & Sustained Stress Testing

- Worker-thread offload / vector-index acceleration for full 30k+ keyframe embedding scans and metadata-only 30k join tuning (`3.31 → 8.15 ms`).
- Forward `AbortSignal` into `embedQuery` for mid-embedding cancellation.
- Relax or document `subject-search.ts` `.slice(0, 20)` disambiguation cap and 500-char query cutoff.
- Multi-hour large-scale stress benchmark campaign.

### Batch 5 — Independent Comprehensive Production Acceptance

- Live Google Drive OAuth backup/restore/disconnect/rate-limit acceptance with a disposable account.
- Live USB/exFAT/FAT32 and NAS/SMB unplug/drop acceptance tests.
- Windows code-signing certificate & signed installer acceptance.
- Real-model identity recognition acceptance on restored media (distinct from synthetic fixtures).

## Batch 2 Closeout (Part A: A1–A8) Dispositions

All remaining Batch 2 review findings from PR `#38` (`e7f4e0d8`) were investigated, fixed, regression-tested, and independently re-reviewed (`0 Critical / 0 High`):

| ID  | Finding                                                                                             | Disposition & Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1  | Legacy `identity_observations` with dual-NULL `content_sha256` & `discovery_observation_id`         | **Fixed.** Added strict 2-branch fail-closed policy in `src/main/services/people/identity-observation-policy.ts`; enforced across `video-identity-service.ts`, `photo-filter-sql.ts`, `identity-repository.ts` (including `getReviewQueue`, `getConfirmedReferenceVectors`, `getObservationsPendingMatching`, `getObservationById`, `getPhotoObservations`), `subject-search.ts`, `home-service.ts`, and `life-story-service.ts`. `database.ts` `recordHashObservationsBatch` binds active pre-hash observations only on first hash and deactivates on rehash. Forward **Migration 34** safely reconciles or non-destructively deactivates ambiguous/rehashed legacy rows while preserving confirmed identity names. (`tests/main/audit-batch2-closeout-a1-a4.test.ts`.) |
| A2  | `INNER JOIN hash_observations` excluded unhashed videos from structured searches                    | **Fixed.** Switched `video-visual-index-service.ts` to `LEFT JOIN hash_observations`, added filename & format extraction, and surfaced `unhashedVideoCount` / `pendingHashNotice` when semantic/identity/integrity data requires hashing. (`tests/main/audit-batch2-closeout-a1-a4.test.ts`.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A3  | Secondary `vm.duration_ms` reads & missing `durationSource` / `partial_recovery` labels             | **Fixed.** Unified duration policy via `video-metadata-policy.ts` (`VideoDurationSource` + `EFFECTIVE_DURATION_SOURCE_SQL`) across Video Search, Gallery, Viewer, Home, Memories, Recovery, and secondary `database.ts` / `memories.ts` paths; surfaced plain-language `"Partial recovered copy"` labels across all UI surfaces.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A4  | Migration 33 lifecycle & observation FK integrity                                                   | **Fixed via forward Migration 34 (`CURRENT_SCHEMA_VERSION = 34`; Migration 33 left untouched).** Cleans dangling observation IDs, rebuilds `video_integrity_reports` and `video_recovery_records` with `ON DELETE SET NULL` FKs, recreates indexes, and rolls back atomically on injected failure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A5  | Leap-day puppy age, parser replacement position, duplicate display names, `.slice(0,20)` truncation | **Fixed.** Added `src/shared/date-utils.ts` (leap-day clamping), positional `removeMatchSpan` and `maskMediaFilenames` rebuilding across `photo-query-parser.ts` and `video-visual-index-service.ts`, removed `.slice(0,20)` truncation in `subject-search.ts`, added duplicate/shared person+pet display-name OR-grouping with `ambiguousIdentities` disambiguation chips and repeated-name dedup. (`tests/main/audit-batch2-closeout-a5-a7.test.ts`.)                                                                                                                                                                                                                                                                                                                  |
| A6  | Document visual search cancellation                                                                 | **Fixed.** Propagated `AbortSignal` into `embedClipText` / `DocumentVisualSearchCoordinator`, added `DOC_VISUAL_CANCEL_OPERATION` IPC with `.strict()` schema and `requestId`, inline `Cancel` button, calm `role="status"` cancelled notice + `Search again`, stale discard, and unmount abort. (`tests/renderer/doc-visual-cancel-and-search-errors.test.tsx`.)                                                                                                                                                                                                                                                                                                                                                                                                        |
| A7  | Raw technical error messages in search UI                                                           | **Fixed.** Added `sanitizeDiagnosticDetail` (strips stack traces, tokens, Electron IPC wrapper prefixes, and Windows/POSIX/UNC paths including spaces) and `mapSearchErrorToUserMessage` in `processing-errors.ts`; wired into `useUnifiedSearch.ts`, `usePhotos.ts`, `useDocuments.ts`, `PhotosSearchBar.tsx`, `SimilarPhotosResultsView.tsx`, and `SearchExceptionsHelpButton.tsx`. (`tests/renderer/search-error-sanitization.test.ts`.)                                                                                                                                                                                                                                                                                                                              |
| A8  | Real-duration end-to-end video acceptance                                                           | **Fixed.** Added `scripts/verify-electron-video-duration-acceptance.mjs` (`verify:video-duration:unpacked`) generating 20 genuine FFmpeg-encoded, FFprobe-verified MP4s (30s, 60s, 299s, 300s, 301s, 14 clips 305–370s, 600s; `124.6 KB`), verifying all 5 boundary queries, pagination (>12), real HTML5 playback (`301.00s`), post-playback, post-restart, 0 errors, and 100% source invariance.                                                                                                                                                                                                                                                                                                                                                                       |

### Technical Hygiene Notes (Deferred / Remaining Low)

- `identity-repository.ts` write/merge helper reads (`updateIdentity` seed refs, `previewMerge`, `mergeIdentities`, `saveAutoObservationsForPhoto`) retain legacy behavior and will be reviewed alongside Batch 4/5 identity lifecycle audits.
- Narrowing an ambiguous identity group in `VideoSearchSection.tsx` keeps the `"Show all matching"` reset control visible; backend omits candidate chips for the already-narrowed group.
