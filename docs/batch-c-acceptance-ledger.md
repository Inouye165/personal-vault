# Personal Vault — Batch C Final Acceptance Ledger

- **Worktree:** `D:\workspace\pv-final-completion`
- **Branch:** `feat/final-desktop-completion` (PR `#35`, stacked `#31 → #32 → #33 → #34 → #35`; PR `#20` superseded/compared)
- **Starting SHA:** `7ab95010b0b8fed7ae68eda66aba4ebf1c031a50`
- **Evidence root:** `D:\workspace\pv-final-evidence\batchC\` (`batchA` and `batchB` preserved untouched)
- **Protected environments:** `D:\organizer`, `D:\workspace\pv-final-acceptance-20261220`, `D:\workspace\pv-ron-full-photo-trial-20261220`, `D:\workspace\pv-ron-photo-acceptance-20261220` (untouched)
- **Allowed dispositions:** `PASS`, `PARTIAL`, `FAIL`, `BLOCKED`, `IN PROGRESS`

---

## Phase 1 — Outstanding Batch B Requirements

| ID     | Requirement                                                                                                                                     | Implementation Location                                                                                            | Verification Method                                                                   | Evidence | Status        |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | -------- | ------------- |
| **1A** | People & Pets default landing page (respecting explicit startup preference)                                                                     | `src/renderer/src/hooks/useAppPreferences.ts`, `src/renderer/src/App.tsx`                                          | Unit tests (`people-landing-page.test.tsx`), updated home/consumer-ux/audit verifiers | Pending  | `IN PROGRESS` |
| **1B** | Complete People & Pets experience (incl. names visible on individual photos & restart)                                                          | `MediaViewerModal.tsx`, `PhotosPanel.tsx`, `PeoplePetsPanel.tsx`, `people-handlers.ts`                             | Code audit + TDD tests + Phase 5 E2E packaged UI + screenshots                        | Pending  | `IN PROGRESS` |
| **1C** | Full historical PR #20 backup UX comparison, M2 re-evaluation & selective restoration                                                           | `docs/batch-c-backup-pr20-comparison.md`, `BackupRestorePanel.tsx`, `backup-utils.ts`                              | Historical diff audit + regression tests + packaged backup/restore                    | Pending  | `IN PROGRESS` |
| **1D** | Reconcile all 200 Batch B visual findings (10M, 174 small targets, 16 truncations), inspect collapsed VaultImportPanel, resolve/doc L1/L4/L5/L6 | `scripts/audit-visual-inventory.mjs`, `src/renderer/src/index.css`, `BackupRestorePanel.tsx`, `DocumentsPanel.tsx` | Full Batch C visual audit + rendered screenshot inspection                            | Pending  | `IN PROGRESS` |
| **1E** | Enable 23 model-dependent tests via shared verified model resolver & diagnose `duplicate-ui.test.tsx` flake                                     | `tests/helpers/verified-model-paths.ts`, 7 model test files, `tests/renderer/duplicate-ui.test.tsx`                | Real-model vitest run + 5× repeat `duplicate-ui.test.tsx` under load                  | Pending  | `IN PROGRESS` |
| **1F** | Diagnose & fix main-process 684–820 ms startup/idle event-loop spike                                                                            | `src/main/index.ts`, `visual-search-coordinator.ts`, `human-adapter.ts`                                            | 3 cold + 3 warm instrumented launches + `audit:responsiveness`                        | Pending  | `IN PROGRESS` |

---

## Phase 2 — Six Independent Engineering Reviews

| Review       | Scope                                                | Reviewer Conversation ID | Status        |
| ------------ | ---------------------------------------------------- | ------------------------ | ------------- |
| **Review 1** | Data Integrity & File Management                     | Pending                  | `IN PROGRESS` |
| **Review 2** | Backup, Restore & Recovery                           | Pending                  | `IN PROGRESS` |
| **Review 3** | AI, Search & Media Functionality                     | Pending                  | `IN PROGRESS` |
| **Review 4** | Consumer Experience & Accessibility                  | Pending                  | `IN PROGRESS` |
| **Review 5** | Performance, Reliability & Scalability               | Pending                  | `IN PROGRESS` |
| **Review 6** | Desktop Security, Installation & Release Engineering | Pending                  | `IN PROGRESS` |

---

## Phase 3 — Consolidated Review Findings & Dispositions

_(Populated once all six independent reviews report back.)_

---

## Phase 4 — Installer, Upgrade & Recovery Acceptance

| Scenario                                                                             | Isolation Status                          | Evidence | Status        |
| ------------------------------------------------------------------------------------ | ----------------------------------------- | -------- | ------------- |
| Static packaging / VC++ / FFmpeg / release-bundle checks                             | Host read-only / build dir                | Pending  | `IN PROGRESS` |
| Isolated migration verification (`stage8-migrations`, `stage8-populated-migrations`) | Temp SQLite DBs                           | Pending  | `IN PROGRESS` |
| Local updater feed verification (`verify:updater`)                                   | Inspected before running                  | Pending  | `IN PROGRESS` |
| Live OS NSIS install / upgrade / shortcut / uninstall / real PDF-DOCX app launch     | Requires isolated Windows VM (never host) | Pending  | `IN PROGRESS` |

---

## Phase 5 — Final End-to-End Consumer Journey

| Step                                                                                                                                                                                                                                                                                                                                 | Evidence                                     | Status        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- | ------------- |
| Fresh launch → onboarding → multi-folder import → duplicates → indexing → People & Pets naming → individual photo names → correction → favorites/collections → NL/doc/video search → backup/verify → incremental/auto backup → restart → remove originals → restore clean profile → open restored photos/docs/videos → SHA-256 match | `D:\workspace\pv-final-evidence\batchC\e2e\` | `IN PROGRESS` |

---

## Phase 6 — Final Sequential Quality Gates & CI

_(Updated with final exit codes, counts, SHA, and GitHub Actions run URL.)_
