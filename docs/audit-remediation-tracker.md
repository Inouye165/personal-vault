# Personal Vault — Comprehensive Audit Remediation Tracker

Baseline verified `origin/main`: `83974f93a008d1a6cd0b7421eb4b571048499de1` (`v0.1.4`, PR `#36`).
Active branch for Batch 1: `fix/audit-batch1-data-integrity-recovery` (isolated checkout `D:\workspace\pv-audit-batch1`; `D:\organizer` left strictly read-only).

## Five-Batch Remediation Plan

| Batch | Scope                                                                                | Status                                |
| ----- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| **1** | **Data integrity, backup reliability, recovery safety, updater/shutdown safety**     | PR #37 (`f0644038`) — Windows CI PASS |
| **2** | **Video metadata, search correctness, People & Pets search, pagination, closeout**   | PR #38 (`7250d7a7`) — Windows CI PASS |
| **3** | **First-time setup, activity visibility, error recovery, self-test, consumer UX**    | PR #39 (`41e65092`) — Windows CI PASS |
| **4** | **Performance, async restore/validation worker, vector cache, Migration 35, stress** | Verified — ready for PR review        |
| 5     | Production-readiness acceptance, packaged Windows, live USB/Drive with approval      | Deferred                              |

## Batch 1 — Verified Findings, Root Causes & Corrections

### Workstream 1 — Backup Integrity Failure (No Destructive Replacement on Transient Read Errors)

- **Independently reproduced (RED on `83974f93`)**: `tests/main/backup-integrity-fault-injection.test.ts` injected a transient `EACCES` read error against an existing healthy `.pvchunk` during an incremental backup; unmodified `engine.ts` + `transport.ts` treated the read error as corruption and triggered replacement (`triggeredRename === 2`).
- **Root causes**:
  - `src/main/services/backup/engine.ts` caught arbitrary read failures during existing-chunk verification and escalated retry attempts (`|| attempt > 1`) into `replaceIfCorrupt: true`.
  - `src/main/services/backup/transport.ts` `LocalFsTransport.writeObjectAtomic` could unlink an existing destination before attempting `renameSync`, and `writeSnapshotManifest` used raw overwriting `renameSync` without temp verification.
- **Corrections**:
  - Distinguished confirmed corruption (`BackupSnapshotError` with code `'destination_corrupt'` or actually read byte-length mismatch) from read/access/unavailable/rate-limit/containment/cancellation errors.
  - Added `expectedCorruptSha256` verification before replacement; removed pre-rename `unlinkSync(objPath)`.
  - Added reversible same-directory backup-swap fallback when direct rename-over-existing fails (`EEXIST`/`EPERM`/`EACCES`), capturing `tempIdentity` `(dev, ino)` before swap, unlinking ONLY our own failed temp file on `verifyErr` before restoring `backupOldPath`, and preserving `backupOldPath` when identity is unproven (`tempIdentity === null`) or existence cannot be probed (`probeExistsSafe`).
  - Hardened `writeObjectAtomic` (`!replaceIfCorrupt`), `writeRepositoryIdentity`, `writeSnapshotManifest`, and `writeSnapshotCompleteMarker` with `verifyTempFileBytes` + `publishExclusiveNoOverwrite` (`linkSync` → `O_EXCL` streaming write + `fsyncSync`, closing `destFd` before partial cleanup) + byte-equality check on `'already_exists'`.
  - Anchored `cleanupJobTempFiles` regexes (`jobId` token boundary + UUID suffix + `lstatSync` regular-file check).
  - Enforced `expectedRepositoryId` mismatch AND missing `repository.json` rejection (`destination_collision`) so swapped empty folders never silently rebind `backup_destinations.repository_id`.
- **Evidence**: `tests/main/backup-integrity-fault-injection.test.ts` (covers transient `EACCES`, disk full, destination removal, cancel, ID mismatch, missing `repository.json`, pre/post-publish failure, `writeSnapshotManifest` collision, `expectedCorruptSha256` guard, anchored `cleanupJobTempFiles`, and `verifyErr` backup-swap rollback; restores Snapshot 1 and verifies SHA-256).

### Workstream 2 — Vault No-Overwrite Publication Race

- **Independently reproduced (RED on `83974f93`)**: `tests/main/vault-no-overwrite-regression.test.ts` injected a competing file at the intended vault destination immediately before publication; unmodified `copier.ts` replaced the competing file and returned `'success'`.
- **Root causes**: `src/main/services/vault/copier.ts` relied on a non-atomic existence check followed by overwriting `renameSync`, and performed a double-read of `manifest.json` in Path A.
- **Corrections**:
  - Replaced `renameSync` publication with kernel-enforced exclusive `linkSync` → `O_EXCL` streaming copy (`copyFileExclusiveWithOwnedIdentity`), capturing `fstatSync(destFd, { bigint: true })` while holding `destFd` open and `fsyncSync(destFd)` before closing.
  - Added single-read `readVaultManifestWithHash` (`lstatSync` symlink/regular-file check + SHA-256 from the same buffer) in `manifest.ts` and used it in `copier.ts` Path A.
  - Added partial-copy cleanup (`copyFileExclusiveFsync` in `manifest.ts`, closing `destFd` in `try/catch` before non-zero `(dev, ino)` verified unlink).
  - Separated happy-path SHA-256 verification from destructive cleanup ownership on `ino === 0n` filesystems (FAT32/exFAT/SMB): valid imports proceed to SHA-256 verification, while `isDestPositivelyOwnedByUs()` returns `false` so cleanup never unlinks unproven files.
- **Evidence**: `tests/main/vault-no-overwrite-regression.test.ts` (7/7 PASS; verifies original bytes, timestamps, paths, and SHA-256 invariance).

### Workstream 3 — Restore & Catalog Recovery Hardening

- **Baseline finding**: All 25 failures reported in the prior restricted-Windows audit were sandbox `linkSync`/`symlinkSync` denials. On this standard Windows host, baseline `npm test` passed `2,857/2,857` (`29` skipped, `0` failed). Nevertheless, `catalog-recovery.ts` now supports environments where hard links are denied or unsupported without compromising ownership safety.
- **Corrections**:
  - `src/main/services/backup/catalog-recovery.ts`: `O_EXCL` fallback persists non-zero `(dev, ino)` ownership into `.pv-recovery-in-progress.json` while `destFd` is open before streaming copy; `cleanupInterruptedCatalogRecoveryTarget` removed `size === 0n` / hash-equality fallbacks and strictly requires matching non-zero `(dev, ino)` ownership (preserving unrelated/foreign catalogs and SQLite sidecars `-wal`/`-shm`/`-journal`); `writeJsonAtomicFsync` writes sibling temp `'wx'` + `fsyncSync` + atomic `renameSync` (never `O_TRUNC` in place) with `closeSync` inside `try/catch`; `completeMarkerPath` uses `exclusive = true`; checks `PRAGMA wal_checkpoint(TRUNCATE)` `busy === 0`, `PRAGMA journal_mode = DELETE`, zero lingering sidecars, and SQLite `errcode === 13` (`SQLITE_FULL`); emits `totalCount: null` for empty vaults.
  - `src/main/services/backup/restore.ts`: in-memory streaming `verifyFileEntryChunks` (no multi-GB temp files in `tmpdir()`), async streaming `hashFileSha256`, `statfsSync` preflight check (handling `bigint` values), deterministic code-unit sorted lock order (`acquireSortedRestoreLocks`), `manifest.schemaVersion` checked in both restore and verify paths, `vault-catalog.db-journal` cleanup, and accurate error remapping in `loadAndValidateRemoteRecoveryPointMetadata` (cancellation, rate limit, unavailability, access denied).
  - End-to-end typed IPC/preload progress and cancellation channels (`BACKUP_CANCEL_VERIFY`, `BACKUP_CANCEL_RESTORE`, `BACKUP_RESTORE_PROGRESS_EVENT`, `BACKUP_CANCEL_CATALOG_RECOVERY`, `BACKUP_CATALOG_RECOVERY_PROGRESS_EVENT`) with `.strict()` Zod validation and top-frame sender verification.
- **Evidence**: `tests/main/backup-recovery-hardening.test.ts`, `verify:recovery:unpacked`, `verify:backup:unpacked`.

### Workstream 4 — Update, Shutdown & Active-Job Safety

- Added `BackupOperationsCoordinator` (`src/main/services/backup/operations-coordinator.ts`) tracking active `restore`, `recovery`, and `verify` operations with normalized parent-child overlap locking (`isSameOrDescendantPath`), cooperative cancellation, and `waitForActiveOperationsToFinish()`.
- Runs interrupted-target cleanup **inside** the tracked operation's `finally` block BEFORE releasing target locks or notifying `UpdateCoordinator`.
- Fixed `UpdateCoordinator` constructor to wire `backupOperationsDrain`, `exportDrain`, and `journalDrain`; added `teardownStarted` guard + `requiresRestart?: boolean` so post-teardown `prepareForUpdateQuit`/`quitAndInstall` errors never re-enable writes or promise `"still ready to use"`.
- Preserved pre-transfer `updateInstallPending` aborts in `BackupCoordinator` so `backup-concurrency.test.ts` #8 & #13 pass while active transfers drain cleanly.
- Forwarded `AbortSignal` into `snapshot-capture.ts` (`worker.terminate()`, journal loop, active vault hash loop).
- Added `AnnotationJournal.drainPendingWrites()` and exported `drainRecoveredLibraryIndexWrites()`, both awaited in `shutdownServicesForQuit()` before `catalog.close()`.
- Fixed `VAULT_REMOVE_SOURCE` to return `RemoveSourceResponseSchema.parse(...)` during update install.
- **Evidence**: `tests/main/audit-batch1-concurrency-updater.test.ts`, `tests/main/backup-concurrency.test.ts`, `tests/main/audit-batch1-integrity-acceptance.test.ts`, `tests/renderer/update-banner.test.tsx`.

### Workstream 5 — Google Drive & Destination Resilience (Simulated Provider Only)

- Preserved `src/main/services/backup/google-drive-auth.ts` OAuth release gate (`isOAuthConfigured`, `isFeatureEnabled`, `hasRequiredDriveFileScope`, PKCE loopback, `safeStorage`, TEST MODE blocking) untouched.
- Added single-flight `inflightRefresh` coalescing per `authGeneration` and bumped `authGeneration` inside `markAuthorizationExpired()`.
- Added request (`30 s`) and transfer (`120 s`) timeouts, separate caller-signal vs timeout handling in `downloadFileBytes` (including aborting/cancelling stalled `res.arrayBuffer()` bodies), HTTP `401` forced refresh with retry loop (including `ensureFolder`/`uploadMultipart` on the final attempt with `onAuthExpired`), `res.body?.cancel?.()` on retries, `parents` verification on `getFileMetadataById` & `committedFileIdCache` (evicted on 404), `allowReusePriorIdOnHashChange` + `name`/`parents`/`size` check on AES-GCM nonce changes (deleted dead duplicate block), and `isValidBackupSnapshotId` across all snapshot methods.
- **Important distinction**: Verified via deterministic simulated provider (`tests/main/backup-google-drive-resilience.test.ts`, `tests/main/backup-google-drive.test.ts`, `verify:simulated-gdrive:unpacked`). Live Google Drive acceptance with a disposable account remains a Batch 5 release gate.

### Workstream 6 — User-Friendly Safety & Recovery Messages

- Unified `formatBackupError()` (`src/renderer/src/components/backup/backup-utils.ts`): matches exact IPC `'Restore operation cancelled'`, `'Verification cancelled'`, `'backup check cancelled'`, `'verify_cancelled'`, and adds `op === 'verify'` branch.
- `BackupRestorePanel.tsx`: `handleVerifySnapshot` preserves existing `verifiedByKey` and avoids setting `failedVerifyByKey` on user cancel.
- `GuidedRestoreWizard.tsx`: subscribes to `onBackupRestoreProgress`, renders measured `<progress>`, adds `Cancel restore` button, and displays calm non-error cancellation notice.
- `UpdateBanner.tsx`: displays `"Personal Vault is finishing your restore before installing the update."` when only restore is active; hides `Retry` and `"still ready to use"` when `requiresRestart` is true; mentions imports, backups, or restores during `available`/`downloading`.
- `getOverviewStatusSummary`: shows plain-language Google Drive rate-limit guidance for `errorCode === 'destination_rate_limited'` instead of `"Reconnect your backup location"`.
- Truthful reassurance: `"Your previous verified backup is still available."` is strictly gated on `hasPreviousVerifiedBackup === true`.

### Workstream 7 — Permanent Regression Suites, CI & 8,000-Item Benchmark

- Added permanent suites wired into `.github/workflows/pr-verify-windows.yml`:
  - `tests/main/audit-batch1-integrity-acceptance.test.ts`
  - `tests/main/backup-integrity-fault-injection.test.ts`
  - `tests/main/vault-no-overwrite-regression.test.ts`
  - `tests/main/backup-recovery-hardening.test.ts`
  - `tests/main/audit-batch1-concurrency-updater.test.ts`
  - `tests/main/backup-google-drive-resilience.test.ts`
- **8,000-item synthetic mixed-library benchmark** (7,000 JPEGs, 750 docs [PDF/DOCX/TXT], 200 duplicates, 40 FFmpeg MP4 videos, 10 × 5 MiB large files; 520 vault import ops / 500 unique vault copies; isolated `D:\workspace\pv-audit-batch1-bench`, removed after measurement):
  - Full backup: `4,829 ms` (`60,356,157` bytes, `1,014` objects)
  - Incremental backup (after deliberate interrupted backup): `2,781 ms` (`4` written, `1,012` reused)
  - Full restore: `2,767 ms` (`1,004` verified files, `500/500` independent SHA-256 matches, `0` mismatched)
  - Cancel response (mid-restore): `1 ms` (cleaned to `'not_restored'`)
  - Main-process event-loop delay during restore: `p50 = 10.02 ms`, `p95 = 10.91 ms`, `max = 191.1 ms`
  - Peak memory: `RSS = 232.3 MB`, `heapUsed = 79.8 MB`
  - Sampled originals invariance: `114/114` matched size, `mtimeMs`, SHA-256 (`0` mismatched)

## Provider-Specific Atomicity & Recovery Guarantees

| Storage / Transport     | New Immutable Objects                                  | Corrupt-Object Replacement                              | Cleanup Ownership Proof                      | Live Hardware Validated? |
| ----------------------- | ------------------------------------------------------ | ------------------------------------------------------- | -------------------------------------------- | ------------------------ |
| **Windows NTFS**        | Exclusive `linkSync` (fallback `O_EXCL` + `fsyncSync`) | Same-dir atomic `renameSync` / reversible backup-swap   | Non-zero `(dev, ino)` verified before unlink | Host NTFS only           |
| **FAT32 / exFAT / SMB** | Exclusive `O_EXCL` + streaming write + `fsyncSync`     | Reversible backup-swap; `backupOldPath` kept if unknown | Fail-closed when `ino === 0n` (no unlink)    | Simulated/unit only (B5) |
| **Google Drive API v3** | Pre-generated IDs + multipart/resumable reconciliation | `replaceIfCorrupt` skips blind `priorCommitted` reuse   | Server-verified metadata (`name`/`parents`)  | Simulated only (B5)      |

## Independent Review History

- **Pass 1**: Reviewer A (`FAIL`: 6H/5M), Reviewer B (`FAIL`: 3H/6M), Reviewer C (`FAIL`: 3H/3M). All addressed.
- **Pass 2**: Reviewer C2 (`PASS WITH NOTES`: 0C/0H/0M), Reviewer B2 (`PASS WITH NOTES`: 0C/0H/2M), Reviewer A2 (`FAIL`: 0C/1H `R2-1` / 4M `R2-2..R2-5`). All addressed.
- **Pass 3**: Reviewer B3 (`PASS WITH NOTES`: 0C/0H/0M), Reviewer A3 (1 residual 1-line Medium at `transport.ts:872` — fixed alongside `manifest.ts:102` `try/catch` around `closeFn`).

## Remaining Limitations & Live Gates (Deferred to Batch 5)

- Live USB/exFAT/FAT32 unplug and NAS/SMB drop acceptance testing (requires physical removable/network media).
- Live Google Drive OAuth backup/restore/disconnect/rate-limit acceptance (requires explicit disposable account approval).
- Real-model identity recognition acceptance on restored media remains distinct from the synthetic `sharp` JPEG structural fixture now used in `verify:restored-media:unpacked`.

## Batch 1 Follow-Up Closeout (A1–A7, PR `#37`)

- **A1 — GitHub verification**: Verified PR `#37` (`fix/audit-batch1-data-integrity-recovery`), added `npm run verify:restored-media:unpacked` to `.github/workflows/pr-verify-windows.yml`, and re-verified CI after follow-up push.
- **A2 — Isolated test launcher**: Fixed `PV_TEST_MODE_ALLOWED_ROOT` → `PV_TEST_ROOT` discrepancy; added reproducible `scripts/generate-isolated-test-launcher.mjs` (BOM-free `test-mode.json`, `app-update.yml` removed, `sanitizeCmdEcho`, `workingTreeDirty`, `BUILD-MANIFEST.json` SHA-256 of exe/`app.asar`/`test-mode.json`/FFmpeg/FFprobe/manifest) and `scripts/verify-isolated-launcher.mjs` (verified banner, isolated catalog, outside scan/backup/vault rejection, simulated Drive, restart persistence, `resources/app.asar.unpacked`, zero console/runtime errors).
- **A3 — Temp-file ownership ambiguity**: Replaced ambiguous underscore-based job temp matching in `src/main/services/backup/transport.ts` with hex-encoded per-job directories (`job-<hex>`) containing atomic temp+fsync+`publishExclusiveNoOverwrite` `.pv-job-owner.json` (hardened `verifyExistingOwner` rejecting symlinks/non-regular files), `snap_<hexSnapId>_<uuid>.tmp`, strict legacy flat fallback regex, and foreign-file preservation.
- **A4 — Catalog recovery UI controls**: Added `onCatalogRecoveryProgress` subscription (guarded by `isRecoveringCatalogRef`), progress bar, `Cancel recovery` button (`data-testid="recover-catalog-cancel-btn"`), `{ operation: 'catalog_recovery' }` error context, and calm non-error cancellation notice (`role="status"`, `data-testid="recover-catalog-cancelled-notice"`) in `src/renderer/src/components/BackupRestorePanel.tsx`. Extended `scripts/verify-electron-catalog-recovery.mjs` Phase 3 to exercise and assert UI cancellation (including absence of `.pv-recovery-complete.json`).
- **A5 — Google Drive refresh edge cases**: Fixed stateless `forceRefreshAccessToken` handling in `ensureFolder` and `uploadMultipart` (`forceRefreshNextAttempt`), preserved `BackupSnapshotError` (calling `onAuthExpired` only for `destination_access_denied`), and added `let bandwidthReserved = false` in `uploadMultipart` so 401 refresh retries never double-reserve `bandwidthMeter`/`rateLimiter`. `google-drive-auth.ts` OAuth gate remains untouched.
- **A6 — Restored-media acceptance fixture**: Replaced gitignored `temp/independent-identity-fixtures/bo_enroll_1.jpg` in `scripts/verify-electron-restored-media.mjs` with a deterministic `sharp` 640×480 RGB JPEG synthetic structural fixture (keeping real-model identity acceptance distinct from structural acceptance). Verified `npm run verify:restored-media:unpacked` PASS.
- **A7 — Permanent opt-in integrity & stress benchmark**: Added `scripts/benchmark-integrity-stress.mjs`, `tests/main/integrity-stress-benchmark.test.ts` (opt-in via `PV_RUN_INTEGRITY_BENCH=1`), and `"benchmark:integrity"` npm script with presets (`baseline8k`, `standard10k`, `catalog-stress`, `acceptance`), numeric CLI validation, and disk-space preflight.
  - **Acceptance run (`--preset=acceptance`, 2026-12-27, isolated temp dir, 181.12 GiB free)**:
    - Workload: `8,000` generated catalog entries (`2,148` physical source files, `2,148` vault import ops, **`2,048` unique physical vault copies**, **`1,080 MiB` unique payload**, `1,187,758,080` logical bytes), `fixtureGenMs=2,256`.
    - Timings: `catalogPopulateMs=1,729`, `vaultImportMs=29,220`, `fullBackupMs=39,109` (`4,100` objects, `1,143,964,375` stored bytes), `incrementalBackupMs=20,068` (`4,100` reused, `0` written), `fullRestoreMs=15,719` (`4,100` verified, `2,048/2,048` independent SHA-256 matches, `0` mismatches), `independentShaVerifyMs=1,878`, `catalogRecoveryMs=5,854` (`2,048` copies, `2,148` locations).
    - Cancellations: backup `1 ms`, restore `2 ms`, catalog recovery `101 ms`.
    - Event-loop delay: `p50=10.48 ms`, `p95=16.43 ms`, `max=2,434.79 ms` (sync spike noted for Batch 4).
    - Memory: peak RSS `287.7 MB` → post `189.2 MB`; peak heap `66.5 MB` → post `54.4 MB`.
    - Originals invariance: `150/150` matched (`0` mismatches).
  - _(Note: Prior 8,000-item metrics above are historical results from a smaller 500-copy / 60 MB workload and are not directly comparable.)_
- **Independent Review A (Follow-Up)**: Audited A2–A7 (`PASS WITH NOTES`, 0C/0H/4M/8L). Remediated all 4 Medium findings (`transport.ts` atomic owner marker + symlink guard, `google-drive-transport.ts` `BackupSnapshotError` preservation + single bandwidth reservation on 401 retry, `verify-isolated-launcher.mjs` strict assertions + manifest/unpacked checks, `verify-electron-catalog-recovery.mjs` strict Phase 3 assertions, `BackupRestorePanel.tsx` `isRecoveringCatalogRef` guard, `benchmark-integrity-stress.mjs` CLI validation & exact count).

## Deferred to Batches 2–4

- **Batch 2**: Video metadata, search correctness, People & Pets search, pagination, incomplete results.
- **Batch 3**: Broad first-time setup UX, activity visibility, general error recovery polish.
- **Batch 4**: Broader performance, background processing, search acceleration, cloud efficiency redesign.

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

## Batch 3 Closeout (Part A: A1–A5) — PR `#39` (`41e65092`)

- **A1 (7 CI failures fixed)**: Fixed false-positive `isDestinationDisconnected` in `BackupRestorePanel.tsx`, `coord.shutdown()` in `try/finally` (`backup-staging-cleanup.test.ts`), single-tx WAL/NORMAL v12 fixture (`document-ocr-repository.test.ts`), and updated the outdated document search placeholder assertion in `scripts/verify-electron-documents-setup.mjs` (`"Search documents…"`). Windows CI run `52460006162` (job `162286353536`): **PASS (`15m4s`)**.
- **A2 (Branch inclusion audit)**: Documented every file of integration-only commit `2578353` and `verify:restored-media:unpacked` in [docs/audit-branch-inclusion.md](audit-branch-inclusion.md).
- **A3 (`BackupSelfTestCoordinator`)**: Unified `BACKUP_TEST_RECOVERY_POINT` and `BACKUP_CANCEL_SELF_TEST` with progress events, atomic `.pv-self-test-owner.json` marker, orphan sweep, streaming SHA-256, honest `outcome`/`verificationScope`, update-install drain guard, and shutdown safety.
- **A4 (Remaining consumer UX notes)**: Renamed `"Back up catalog only"` → `"Back up library details only"`, removed unused `showSecondaryOpenButton`, fixed `.activity-progress-bar`, sanitized `latestJob.errorMessage` in `home-service.ts`, and fixed restart recovery for zero-discovered cancelled/failed/paused onboarding scans.
- **A5 (`verify:restored-media:unpacked`)**: Confirmed reproducible from a clean checkout whenever PR `#37`'s synthetic `sharp` fixture is included.

## Batch 4 — Performance, Responsiveness & Sustained Stress Testing (`perf/audit-batch4-responsiveness-and-stress`)

Stacked cleanly on `audit-batch4-base` (`32884dbfb0ca78bbd850681b4582936e255930fc`) = `origin/main` + PR `#37` + PR `#38` + PR `#39`.

### Key Optimizations Implemented

- **Parts C & H (Backup, Restore & Cloud Efficiency)**: `validateCatalogSqliteFileAsync` off-main-thread `worker_threads` validation (IIFE-wrapped with `db.close()` before `postMessage`, logged errors); async Phase B restore publish (`rename`, deduped `mkdir`, yielding every 32 files) and async bottom-up staging cleanup (`safeRemoveDirectoryTreeBottomUpAsync`, `ino === 0n` guard, `:` rejection); `computeObjectId` pre-check before `encodeChunk` (full cryptographic read-back verification retained) + bounded chunk concurrency (`4`); `inspectRecoveryPointStatusAsync` `preverifiedManifestSha256` guard & hoisted `readFile`; `LocalFsTransport` validated read context invalidated on mutations/errors; `GoogleDriveTransport` lazy per-prefix `listChildren` ID cache with coalesced `prefixListingInFlight` and full-prefix invalidation on `replaceIfCorrupt`/404; atomic `SimulatedGoogleDriveService.saveState()` + `flushState()` wired in `shutdownServicesForQuit`; `UpdateCoordinator` checks `backupOperationsDrain.isSelfTestActive?.()`; `cancelSelfTest` tracks actual `cleanupVerified` and returns real cancelled `runId`.
- **Parts D & G (Search, Video & SQLite)**: `VideoKeyframeVectorCache` (`WeakMap<DatabaseSync, ...>` isolation, global `100,000`-frame LRU cap, `bumpMutationSeq()`/`getMutationSeq` freshness, `sha256Table` memory accounting, `512`-frame cooperative yielding with `AbortSignal`); `fastDotProduct` (4-way unrolled with bounds guards) + `tryViewAlignedEmbeddingVector` (`try/catch`) + `isValidUnitEmbeddingVector`; **Migration 35 (`CURRENT_SCHEMA_VERSION = 35`)** additive covering indexes (`idx_discovery_current_observed`, `idx_vault_copies_sha_size`, `idx_video_keyframes_model_current_covering`, `idx_video_recovery_records_lookup`); guarded `effectiveDurationMsSql` on photos, `LEFT JOIN vaults v_all` in `home-service.ts`, chunked `IN (...)` queries (`chunkIds()`) in `getEffectiveDocumentClassificationsBatch()`, hoisted `db.prepare()` statements, caller-respected `PRAGMA busy_timeout`, and `checkpointWalPassive()`.
- **Parts E & F (Media, Worker Budget & Schedulers)**: `ThumbnailDiskCache` incremental LRU index (`indexEpoch` + `keyGenerations`), `ENOENT`-only index removal, confirmed-unlink `stagingBytes` accounting, serialized `cleanupStagingFiles()`, win32-scoped separation cache with `lstat` fingerprints; `AppWorkerBudget` priority queues (`interactive`/`background`), 1-slot reservation at `maxLiveWorkers >= 3`, anti-starvation (`maxInteractiveConsecutive = 4`), bounded waiter queue (`64`), `AbortSignal` cleanup, `try/catch` around `getExternalLiveWorkers`, `promote()` reservation guard; `OnnxMediaWorkerClient` single-flight `releaseInFlightPromise` + `queuedWhileReleasing`; removed `onnxMediaWorkerClient.release()` from `tryReleaseExternalIdleWorker()`; `usePhotos.ts` (`useMemo`, `{ queuedOnly: true }` + `.catch(() => {})`); `PhotosPanel.tsx` (rAF-throttled scroll with cleanup); cooperative `shouldYield` hooks on `AutoDocumentProcessingScheduler` / `AutoVideoIndexScheduler`.
- **Parts B & I (Observability & Permanent Stress Harnesses)**: Extended `StagePerfProfiler` (mid-stage peak RSS/heap/external sampling, throughput, `syncBlockedFullStage`, `zeroTickStage`, stall counting, SHA-256 path redaction, JSON report export). Added `npm run perf:quick` (in `.github/workflows/pr-verify-windows.yml`, triggers include `'perf/**'`), `npm run stress:interruptions` (incl. `backup-catalog-recovery.test.ts` `SIGKILL` tests), `npm run stress:sustained`, `npm run verify:electron-responsiveness:unpacked`, and expanded `benchmark:integrity` presets (`catalog-100k`, `catalog-500k`, `physical-5gib` with sentinel + containment guard on `--work-dir`).

### Measured Results Summary

See [docs/benchmarks/batch4-before-after-summary.json](benchmarks/batch4-before-after-summary.json):

- **30,000-keyframe video search (`n=30` warm)**: full embedding p50 **`195.82 → 20.55 ms` (9.5× faster)**, metadata p50 **`7.74 → 2.12 ms` (3.6× faster)**, filtered p50 **`15.85 → 5.73 ms` (2.8× faster)**, separated `coldCacheBuildMs = 251.03 ms`.
- **8,000-catalog / 2,048-copy / 1,080 MiB acceptance**: full backup **`30,146 → 20,500 ms` (quiet) / `22,589 ms` (v2)**, incremental backup **`15,290 → 9,503 ms` (quiet) / `9,928 ms` (v2)**, `full_restore` max event-loop delay **`1,669.33 → 77.79 → 48.30 ms` (34.6× lower)**, worst app stage max EL **`1,747.98 → 100.53 ms`**, peak RSS **`288.9 → 228.1 MB` (quiet) / `238.5 MB` (v2)**, `2,048/2,048` independent SHA-256 matches, `150/150` originals invariant.
- **Scale & physical presets**: `catalog-100k` `full_restore` max EL **`907.54 → 399.77 ms`** (remaining cost is sync `fsync`'d `rebindRestoredCatalogSqlite` across 100k rows); `catalog-500k` PASS (`197.5 MB` peak RSS, `0` mismatches); `physical-5gib` (`5,120 MiB` unique high-entropy payload) PASS (`fullRestore = 31.51s` at `162.49 MiB/s`, `max EL = 103.68 ms`, `peak RSS = 237.8 MB`, `2,560/2,560` SHA matches, `150/150` originals invariant).
- **Electron responsiveness (`n=30`, 1 warmup, `sandboxMode: no-sandbox (test-mode only)`)**: `clickAckMs` `0.2 / 0.3 ms`, `navigationMs` `9.9 / 11.6 / 11.7 ms`, `ipcRoundTripMs` `0.2 / 0.5 ms`, `warmStartupMs` `391 ms`, main EL `32.34 / 32.47 ms`.
- **Sustained concurrent 2-hour stress run (`125m` active + `5m` idle, [docs/benchmarks/batch4-sustained-2h-summary.json](benchmarks/batch4-sustained-2h-summary.json))**: **PASS** (`7,800s` actual elapsed, `125` telemetry samples, `2m` mid-idle pause at `3,758–3,878s`, `915` backups, `915` verifications, `458` restores, `457` cancellations, `915` restarts, `915` WAL checkpoints, `13,725` queries, `915` document queries, `350` thumbnail ops, **`errors: 0`**, `originalFilesVerified: 250 / 0 mismatches`, `catalogIntegrityOk: true`, `foreignKeyViolations: 0`). Heap **`56.6 → 57.0 MB` (`peak 61.7 MB`)**, RSS **`136.2 → 195.0 → 194.4 MB` (`peak 195.3 MB`, flat across idle recovery)**, `dbSizeMB: 1.46`, steady-state `walSizeMB: 0`, active EL **`median p50 = 15.12 ms / median p95 = 16.07 ms / worst p95 = 16.40 ms / maxSingle = 427.56 ms`**, idle CPU `0.1%`.

### Independent Reviews & Verification

- 4 independent read-only reviews (Reviewers A, B, C, D) completed → all Critical/High/Medium findings fixed → Independent Re-Review verdict: **APPROVE WITH NOTES (24/24 CLOSED, 0 newly introduced C/H/M bugs)**.
- `npm test`: **`3,100 passed | 7 skipped | 0 failed | 0 unhandled errors`** (`150.28s`).
- `typecheck`, `lint -- --max-warnings=0`, `perf:quick`, `stress:interruptions`, `verify:sustained-perf`, `verify:ffmpeg`, `build`, `build:unpack`: all **EXIT 0**.
- **20 / 20** unpacked Electron verifiers: **PASS (`EXIT=0`)**.
