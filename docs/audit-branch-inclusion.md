# Audit Remediation — Branch Inclusion & Integration Audit

This document tracks exact branch ownership, commit ancestry, and reconciliation of integration-only commits across Batches 1–3 (and the Batch 4 stacked branch).

## Open Pull Request Branches

| PR  | Branch                                        | Scope                                                                                      | Base (`origin/main`)                                                      |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| #37 | `fix/audit-batch1-data-integrity-recovery`    | Backup, vault, recovery, updater, Drive safety, integrity benchmark                        | `83974f93a008d1a6cd0b7421eb4b571048499de1`                                |
| #38 | `fix/audit-batch2-search-correctness`         | Video metadata policy, Migration 33/34, filter-before-limit, pagination                    | `83974f93a008d1a6cd0b7421eb4b571048499de1`                                |
| #39 | `feat/audit-batch3-consumer-experience`       | Consumer UX, onboarding recovery, activity, backup self-test, B12 profiler                 | `83974f93a008d1a6cd0b7421eb4b571048499de1`                                |
| B4  | `perf/audit-batch4-responsiveness-and-stress` | Performance, async restore/validation worker, vector cache, Migration 35, stress harnesses | Stacked on `audit-batch4-base` (`32884dbf`) = `main` + PR #37 + #38 + #39 |

## Batch 3 Closeout Follow-Up (`41e6509`)

- Updated PR #39 (`feat/audit-batch3-consumer-experience`) from `dfd7c39` to `41e65092eeac310d87cd35a819f6898032171727` after fixing the outdated document search placeholder assertion in `scripts/verify-electron-documents-setup.mjs` (`"Search documents…"`).
- Verified Windows CI run `52460006162` (job `162286353536`): **PASS** (`15m4s`).
- Also applied the identical 1-line assertion update on the Batch 4 stacked branch so clean combined verification passes identically.

## Reconciliation of Integration-Only Commit `2578353`

Previously, `D:\workspace\pv-audit-integration` contained commit `2578353d5de03cd56f7fadffc77464e89ae9c258` (`fix(integration): resolve merge leftovers, align backup UX assertions, and wire B12 stage profiler`), which touched 5 files only inside the integration checkout.

| File in `2578353`                                    | Reason It Existed                                                                                                                    | Owning Branch / Disposition                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/renderer/src/components/BackupRestorePanel.tsx` | Import alias reconciliation between PR #37 (`formatUnifiedBackupError`) and PR #39 (`formatConsumerBackupError`)                     | Mechanical merge resolution only (PR #39 cleanly calls `formatConsumerBackupError` on its own base; reconciled when merging PR #37 + #39).                                                                                   |
| `src/renderer/src/components/UnifiedSearchPanel.tsx` | Merge leftover cleanup between PR #38 (`isCancelled` UI) and PR #39 (pending/partial notices)                                        | Mechanical merge resolution only: **preserve PR #38's `isCancelled` / `"Search Photos again"` / `"Search Documents again"` UI** and drop unused `photoUnindexedCount`/`docUnindexedTracks` vars when combining PR #38 + #39. |
| `tests/renderer/backup-consumer-ux.test.tsx`         | Regex alignment for PR #37's `formatBackupError` phrasing vs PR #39's phrasing                                                       | PR #39 stays exact against PR #39's own `backup-utils.ts`; Batch 4/combined merge aligns only where PR #37's wording wins.                                                                                                   |
| `scripts/benchmark-integrity-stress.mjs`             | Forwarded `stageProfile` JSON field from `tests/main/integrity-stress-benchmark.test.ts` (PR #37) using `StagePerfProfiler` (PR #39) | Cross-branch feature dependency: belongs on the **Batch 4** stacked branch (`perf/audit-batch4-responsiveness-and-stress`), NOT duplicated onto PR #37 or PR #39.                                                            |
| `tests/main/integrity-stress-benchmark.test.ts`      | Wired PR #39's `StagePerfProfiler` into PR #37's acceptance benchmark                                                                | Cross-branch feature dependency: belongs on the **Batch 4** stacked branch (`perf/audit-batch4-responsiveness-and-stress`).                                                                                                  |

## Reconciliation of `verify:restored-media:unpacked` (A5)

- PR #37 (`f0644038`) updated `scripts/verify-electron-restored-media.mjs` (+23/-8 lines) to replace the gitignored `temp/independent-identity-fixtures/bo_enroll_1.jpg` dependency with a deterministic `sharp` 640×480 RGB JPEG synthetic structural fixture.
- PR #39 branched directly from `origin/main` (`83974f93`), which still carried the older script requiring `bo_enroll_1.jpg`.
- Therefore, `verify:restored-media:unpacked` runs reproducibly from a clean checkout whenever PR #37 is included (fresh combined B1+B2+B3 integration and Batch 4).

## Policy Confirmation

No accepted feature or bug fix exists solely in a temporary integration checkout. Every feature/fix commit lives on its owning PR branch (#37, #38, #39, or Batch 4).
