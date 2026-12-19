# Backup & Restore Recovery — 3-Way Comparison

Date: December 19, 2026  
Active branch: `feat/people-and-pets` (PR `#30`, base `2628414`)

This document compares:
1. **Previously approved UX branch** — `feat/backup-restore-ux` (`4157c2d..6b2aa8e`, read-only worktree `D:\workspace\pv-backup-restore-ux`, PR `#20` open & unmerged).
2. **Current production/main baseline** — `origin/main` (`312c0bb`, released as `v0.1.2` incorporating PRs `#15`, `#17`, `#21–#29`).
3. **Current Stage 5 branch** — `feat/people-and-pets` (`2628414`, PR `#30`, incorporating Stage 4C usability repairs `c17d16a` + `SimulatedGoogleDriveService`).

## 1. Feature-by-Feature Matrix

| Area / Capability | `feat/backup-restore-ux` (`6b2aa8e`) | `origin/main` (`312c0bb`) | `feat/people-and-pets` (`2628414`) | Disposition |
| --- | --- | --- | --- | --- |
| **Guided first-time wizard** (`overview` → `choose_destination` → `recovery_key` → `review_backup` → `verified`) | Full 5-step wizard with friendly wording and single primary action | Flat form with exposed technical fields | Friendly destination choice cards (`c17d16a`) + collapsed advanced settings, still missing full wizard steps & key walkthrough | **Recover & unify** into modular wizard under current design tokens |
| **Friendly location cards** (Google Drive, USB drive, Another folder) | Large selectable cards, no jargon (`NAS`, `transport`, `chunking`, `manifest`, `OAuth`) | Technical dropdown/labels (`Local folder or USB drive (Full speed)`, `NAS`) | Large choice cards added in `c17d16a` | **Retain & enhance** with USB auto-discovery + status |
| **USB drive auto-discovery & binding** (`location-info.ts`, `BACKUP_LIST_USB_DRIVES`) | Detects removable/USB drives, friendly volume labels, free/total bytes, suggested folder, volume-serial mismatch guard | Not present | Not present | **Recover** (`location-info.ts` + IPC + UI) |
| **Destination status & freshness tracking** (Migration `24`/`25` → Migration `27`) | `backup_snapshot_verifications`, `last_verified_fingerprint`, `getDestinationStatuses()` returning `up_to_date`, `changes_to_back_up`, `never_backed_up`, `disconnected`, `unknown` | Not present | Not present (Home derives rough `vc.verified_at_ms <= lastVerifiedAtMs`) | **Recover** idempotently as Migration `27` |
| **Recovery-key file exclusion warning** (`recovery-key-files.ts`, `backup_excluded_vault_copies`) | Scans catalog/vault for exported `personal-vault-recovery-key*.txt` files, warns user, allows excluding from snapshots | Not present | Not present | **Recover** (backend + UI warning) |
| **Recovery key generation, save & copy walkthrough** | `PVK-...` generator, Save to file (`backup:save-recovery-key-file` refusing scanned/vault dirs & existing files via `wx`), Copy to clipboard, checkbox confirmation, typo hints | Manual password input only (`local-protect-with-key-checkbox` + confirm input) | Same manual input from Batch A (`0f2131b`) | **Recover & combine** with Batch A encryption-mode mismatch blocking & non-logging |
| **Pre-restore key verification** (`BACKUP_CHECK_RECOVERY_KEY`) | Validates recovery key BEFORE restore (`not_checked`, `checking`, `verified`, `failed`) | Only discovers wrong key during restore attempt | Only discovers wrong key during restore attempt | **Recover** while preserving `BackupSnapshotIdSchema` & `expectedRepositoryId` |
| **Live verification progress stream** (`BACKUP_VERIFY_PROGRESS_EVENT`) | Streams `reading_index`, `checking_catalog`, `checking_files`, `retrying`, `complete`, `failed` | Static waiting state | Static waiting state | **Recover** |
| **Google Drive 403/429 backoff & request-loop fix** (`e505268`) | `destination_rate_limited`, `retryAfterSeconds`, `computeRetryDelayMs`, `isRetryableHttpResponse`, paginated `listFolders`, `findOrCreateDefaultBackupFolder`, `verifyFolderWritable` | Not present | Not present | **Recover** |
| **Simulated Google Drive (TEST MODE only)** | Not present | Not present | `SimulatedGoogleDriveService` (`pv-sim-drive-*`, zero network, blocked in prod) | **Retain & extend** with `isConfigured`, `isFeatureEnabled`, `findOrCreateDefaultBackupFolder`, `verifyFolderWritable`, and TEST-MODE-only expiry trigger |
| **Guided 4-step / 8-stage Restore Wizard + recovered library listing/opening** | Guided restore (`choose_backup`, `enter_key`, `confirm_restore`, `recovered`), default safe target dir, `backup:list-recovered-libraries`, `backup:open-recovered-library`, `backup:show-item-in-folder` | Raw path inputs | Raw path inputs | **Recover with TEST MODE containment** (`resolveDefaultRestoreDirs` inside `testModeConfig.rootDir`, pass `--test-mode`/`--test-root` on launch) |
| **Inline `?` HelpPill** (`HelpPill.tsx`) | Accessible Escape/focus-restoring popover explaining unfamiliar terms | Not present | Not present | **Recover** |
| **Batch A `AUD-01` staging cleanup containment** (`staging-cleanup.ts`) | Older unhardened cleanup | Present (PR `#23`) | Present | **MUST RETAIN** |
| **Batch A `AUD-02` concurrency & atomic transitions** (`activeOp`, `TERMINAL_BACKUP_JOB_STATUSES`, `transitionJobStateIfStatus`) | Older coordinator | Present (PR `#23`) | Present | **MUST RETAIN** |
| **Batch A `AUD-03` encrypted crash reconciliation** (anti-downgrade checks, symmetric `.pv-snapshot-in-progress.json`) | Older reconciliation | Present (PR `#23`) | Present | **MUST RETAIN** |
| **Batch A `AUD-06` renderer action locks & stale guards** | Older UI handlers | Present (PR `#23`) | Present | **MUST RETAIN** |
| **Batch A `AUD-22` backup safety** (`BackupSnapshotIdSchema`, `safeLstatForContainment`, `expectedRepositoryId`) | Not present | Present (PR `#23`) | Present | **MUST RETAIN** |
| **Local/USB encryption default & mismatch blocking** (`0f2131b`) | Present in wizard | Present (PR `#23`) | Present | **MUST RETAIN** |
| **Windows 8.3 short-path containment** (PR `#29`) | Not present | Present | Present | **MUST RETAIN** |
| **TEST MODE isolation & `PV_TEST_MODE`** (PR `#28`) | Not present | Present | Present | **MUST RETAIN** |
| **Regression tests** | `tests/renderer/backup-ux.test.tsx`, `tests/main/verify-electron-backup-restore-harness.test.ts`, extended `backup-coordinator/google-drive/ipc.test.ts` | Batch A tests (`backup-staging-cleanup`, `backup-concurrency`, `backup-encrypted-reconciliation`, `backup-safety-aud22`, `backup-local-encryption`, `backup-action-responses`) | Batch A + `backup-simulated-drive.test.ts` + `backup-guided-ux.test.tsx` | **Retain all & add recovered tests + real-UI Simulated Drive E2E** |

## 2. Security & Architectural Conflicts Resolved

1. **Schema Migration Numbering**: `feat/backup-restore-ux` used Migrations `24` and `25` on top of `v23`. `feat/people-and-pets` already occupies Migrations `24` (`add_scan_job_skipped_reasons`), `25` (`people_and_pets_identity_foundation`), and `26` (`home_favorites_pinned_identities_and_memories`). The backup freshness/exclusion/verification schema is therefore integrated cleanly as **Migration `27`** (`backup_freshness_exclusions_and_verifications`) with idempotent column/table guards.
2. **No Overwrite of Batch A Security**: Rather than merging `feat/backup-restore-ux` (which branched before PR `#23`, `#28`, and `#29`), all recovered modules are selectively integrated around `staging-cleanup.ts`, `activeOp`, `TERMINAL_BACKUP_JOB_STATUSES`, `expectedRepositoryId`, `BackupSnapshotIdSchema`, `safeLstatForContainment`, and `testModeConfig.assertPathAllowed(...)`.
3. **TEST MODE Containment for New IPC**: `backup:inspect-copy-folder`, `backup:save-recovery-key-file`, `backup:show-item-in-folder`, `backup:open-recovered-library`, and default restore directories enforce `testModeConfig.assertPathAllowed` when TEST MODE is active. Opening a recovered library in TEST MODE passes `--test-mode` and `--test-root`.
4. **Simulated Google Drive Isolation**: `backup:gdrive-simulate-expiry` is strictly gated to `testModeConfig?.enabled && activeSimDrive` and never rendered outside TEST MODE. Simulated Drive runs are always badged as simulated and never presented as live Google Drive verification.
5. **Preload Sandbox**: All new Zod schemas stay free of Node imports (`src/shared/validation/backup-ipc-schemas.ts` and `backup-snapshot-id.ts`), keeping `out/preload/index.js` dependent only on `'electron'`.
6. **Recovery Key Non-Logging**: Recovery keys are never logged, stored in diagnostic output, or persisted in SQLite.
