# Personal Vault — Batch 3 Consumer Experience Usability Audit

- **Branch:** `feat/audit-batch3-consumer-experience` (branched from `origin/main` `83974f93a008d1a6cd0b7421eb4b571048499de1`)
- **BEFORE Baseline:** Unmodified `D:\workspace\pv-audit-integration\dist\win-unpacked\Personal Vault.exe` (`c45c0a064ab01ec5371e26cad6763f95bd5f5faa`)
- **AFTER Build:** `D:\workspace\pv-audit-batch3\dist\win-unpacked\Personal Vault.exe`
- **Audit Script:** `scripts/audit-batch3-usability-profiles.mjs` (16 isolated synthetic profiles)
- **Responsive Script:** `scripts/verify-batch3-responsive.mjs` (`800/1024/1280/1440 px`, Light/Dark, `100%/125%/150%` DPI)
- **Evidence Directory:** `D:\workspace\pv-audit-batch3-evidence\` (`before/`, `after/`, `responsive/`, `before-inventory.md`, `before-raw-results.json`, `after-raw-results.json`)
- **Safety:** 100% synthetic files, isolated `TEST MODE` profiles, Simulated Google Drive only. Zero access to `D:\organizer` or production data.

## Resolved Ambiguity — Default Landing Page

The initial B1 auditor flagged landing on **People & Pets** as a defect relative to **Home**. Per Ron's explicit previously expressed product preference, **People & Pets remains the default post-onboarding landing page** when no explicit user preference is stored. Users can switch cleanly between **People & Pets** and **Home** in **Settings → General → Startup ("When Personal Vault opens")**, and explicit choices persist across restarts.

## Before-and-After Usability Issue Inventory

| # | Priority | Issue (BEFORE) | Resolution (AFTER) | Evidence |
| --- | --- | --- | --- | --- |
| 1 | P0 | **Onboarding dead end:** Cancelling/failing a scan with 0 files found left 0 enabled buttons (`Start browsing` disabled, no retry/folder action). | Always offers enabled recovery actions (`Try again`, `Choose another folder`, `Start browsing` / `Explore first`) across all 14 onboarding states. | `05-onboarding-cancelled-dead-end.png` |
| 2 | P0 | **Incorrect reassurance after stop/cancel:** Subtitle still claimed *"We'll finish preparing everything in the background"* after scanning stopped. | Replaced with state-accurate copy (`onboarding-copy.ts`): *"Setup stopped"* and accurate discovered counts. | `05-onboarding-cancelled-dead-end.png` |
| 3 | P1 | **Stale `ScanCompletionCard` covered Home dashboard** for returning users. | Non-blocking completion summary; Home immediately displays search, backup status, and recent photos. | `03a-populated-home.png`, `03c-populated-home-dark.png` |
| 4 | P1 | **Failed backup hidden below the fold on Home.** | Elevated critical backup failure alerts to the top of Home (`role="alert"`) with direct `Review backup` action and amber header Activity pill (`Needs attention`). | `12a-failed-backup-home.png`, `12c-failed-backup-activity.png` |
| 5 | P1 | **800px Documents OCR banner clipping collision.** | Fixed flex/grid wrapping so status heading, `Read scanned pages`, `View details`, and `Review skipped files` wrap cleanly with zero collision at `800×720`. | `15b-documents-narrow-800.png` |
| 6 | P1 | **Missing library-level unavailable-originals banner in Photos.** | Added prominent amber banner above the Photos grid explaining disconnected folders with `View Settings` action. | `08b-missing-originals-photos.png` |
| 7 | P1 | **Unexplained blank broken-image icons on Home.** | Added plain-language fallback labels in `HomeRecentMediaGrid.tsx` and `MemoryGalleryView.tsx`. | `11a-verified-backup-home.png` |
| 8 | P2 | **Raw POSIX error code `(ENOSPC)` exposed.** | Mapped via `formatBackupError()` / `stripPosixErrorCodeTags()` across `BackupRestorePanel.tsx`, `HomeBackupStatusBar.tsx`, and `useUnifiedActivity.ts`. | `12a-failed-backup-home.png`, `12b-failed-backup-panel.png`, `12c-failed-backup-activity.png` |
| 9 | P2 | **People & Pets copy mismatch** (`"Look for people & pets"` vs `Get started`). | Aligned empty-state guidance to `"Get started"` and added synchronous double-click guards (`inFlightRef`) to naming/correction actions. | `07-offline-app.png`, `14a-people-pets-awaiting-naming.png` |
| 10 | P2 | **Misleading partial search progress** (`preparing 0 of 7 (0%)` when 3 of 10 already ready). | Replaced with incremental plain-language wording (`"Photo search: 10 left to prepare"` / `"X of Y ready · Z remaining"`). | `16b-partially-searchable-search.png` |
| 11 | P2 | **Severely truncated photo card filenames** (`birthd...`, `dobby...`). | Switched card footer to a 2-row CSS Grid showing full filenames above size/actions. | `03b-populated-photos.png` |
| 12 | P2 | **Disabled `Search` button looked active (bright blue).** | Styled `.btn-primary:disabled` muted with accessible `title` hint. | `16b-partially-searchable-search.png` |
| 13 | P2 | **Jargon & detached action button in Backup settings.** | Plain consumer wording (`saved copies, library details, and tags`) with primary action inside the setup callout. | `10-missing-backup-destination.png`, `11b-verified-backup-panel.png` |
| 14 | P2 | **Documents re-prompted preparation after completion.** | Shows `"Your documents are ready to search."`, clear status counts, and expandable `Review skipped files` with targeted retry. | `15b-documents-narrow-800.png` |
| 15 | P2 | **Unified Activity indicator & drawer missing.** | Added global `ActivityIndicator` + accessible `ActivityPanel` (`useUnifiedActivity`, 7 states, honest progress, focus trap, Escape close, single-flight bounded polling, zero duplicate scan listeners). | `12c-failed-backup-activity.png` |
| 16 | P2 | **Isolated Backup Self-Test (`Test my backup`) missing.** | Added fail-closed `src/main/services/backup/self-test.ts` restoring into `<userData>/backup-self-test/<uuid>`, checking SQLite `integrity_check` read-only, verifying cleanup, and redacting secrets/paths. | `11b-verified-backup-panel.png` |

## Additional Verification Notes

- **Automated runtime errors:** `0` console errors and `0` uncaught runtime exceptions across all 16 usability profiles.
- **Horizontal overflow:** `0 px` across all 16 profiles.
- **Known methodology gaps:**
  - `verify:packaged-ui:unpacked` requires pre-cached `temp/fresh-verified-models/` (not present on this machine).
  - `verify:restored-media:unpacked` requires `temp/independent-identity-fixtures/bo_enroll_1.jpg` (not present on this machine).
  - CDP offline emulation only blocks renderer requests, not main-process Node downloads.
  - Real Google Drive OAuth, live USB/exFAT/NAS unplug tests, code-signed installers, and multi-hour sustained stress testing remain scheduled for Batches 4–5.
