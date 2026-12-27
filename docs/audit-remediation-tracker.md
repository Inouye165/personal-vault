# Personal Vault — Comprehensive Audit Remediation Tracker

Baseline verified `origin/main`: `83974f93a008d1a6cd0b7421eb4b571048499de1` (`v0.1.4`, PR `#36`).
Active branch for Batch 1: `fix/audit-batch1-data-integrity-recovery` (isolated checkout `D:\workspace\pv-audit-batch1`; `D:\organizer` left strictly read-only).

## Five-Batch Remediation Plan

| Batch | Scope                                                                            | Status    |
| ----- | -------------------------------------------------------------------------------- | --------- |
| **1** | **Data integrity, backup reliability, recovery safety, updater/shutdown safety** | In review |
| 2     | Video metadata, search correctness, People & Pets search, pagination, incomplete | Deferred  |
| 3     | First-time setup, activity visibility, error recovery, general consumer UX       | Deferred  |
| 4     | Performance, background processing, search acceleration, cloud efficiency        | Deferred  |
| 5     | Production-readiness acceptance, packaged Windows, live USB/Drive with approval  | Deferred  |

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
