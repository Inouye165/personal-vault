# Batch B Correction List (Consumer Experience, Usability, Accessibility & Backup UX)

Prepared from the Batch A5 visual inventory (`D:\workspace\pv-final-evidence\batchA\visual\`), direct screenshot inspection, and source review (`temp/batchA-source-inventory.md`). **Batch B implementation has NOT started.**

Evidence root: `D:\workspace\pv-final-evidence\batchA\visual\` (contact sheet: `index.html`, machine data: `findings.json`, `matrix.json`, `coverage.md`).

---

## 1. Prioritized Actionable Findings

### P0 / High — Backup & Restore UX Contradictions & Regressions

1. **Contradictory backup completion, verification, and file-count messages**
   - **Screen**: Backup & Restore — Overview (`backup-overview`)
   - **Screenshot**: `screenshots/backup-overview/light-1366x768@100.png`
   - **Description**: Immediately after a backup completes, the top green banner states _"Backup completed successfully"_ and _"Your backup is up to date. Last verified Dec 23, 2026, 5:09 AM."_ Directly below it, _"Latest backup"_ states _"Not yet verified — run Verify backup to check every file"_, _"Vault files included"_ states _"File count unavailable — Encrypted backup is locked"_, and _"Next backup destination"_ states _"18 files included"_.
   - **User impact**: Ordinary users cannot tell whether their backup is safe, verified, or missing files.
   - **Recommended correction**: Derive all overview banners and cards from a single reconciled status model. Distinguish _"Backup saved"_ from _"Backup verified"_. Never display _"Last verified"_ when verification has not run, and avoid showing _"File count unavailable"_ alongside _"18 files included"_ without explaining that one refers to the locked encrypted manifest and the other to the local estimate.
   - **Relevant source files**: `src/renderer/src/components/BackupRestorePanel.tsx` (~2311–2373, 2464, 2770, 2828–2845), `src/renderer/src/components/backup/backup-utils.ts` (~298, 425, 441, 524).
   - **Suggested regression coverage**: Unit tests asserting no contradictory verified/unverified text on all job/freshness states; extend `scripts/verify-electron-backup-restore.mjs`.

2. **Missing accessible names on 9 buttons in Backup & Restore**
   - **Screen**: Backup & Restore — Overview (`backup-overview`)
   - **Screenshot**: `screenshots/backup-overview/light-1366x768@100.png` (flagged at `1280x720@100%`)
   - **Description**: Automated accessibility scan found 9 visible `<button>` elements without text, `aria-label`, or `title`.
   - **User impact**: Screen-reader users cannot identify icon-only or collapsed backup controls.
   - **Recommended correction**: Audit all icon-only/expand buttons in `BackupRestorePanel.tsx` (and `RecoveryKeySetupCard.tsx` / `GuidedRestoreWizard.tsx`) and add plain-language `aria-label` attributes.
   - **Relevant source files**: `src/renderer/src/components/BackupRestorePanel.tsx`, `src/renderer/src/components/backup/RecoveryKeySetupCard.tsx`.
   - **Suggested regression coverage**: Accessibility assertion in `scripts/audit-visual-inventory.mjs` expecting 0 unlabeled buttons on `backup-overview`.

3. **Stale global search query persists into Backup & Restore / Restore Wizard / Settings**
   - **Screens**: `backup-overview`, `restore-wizard-pick-point`, `semantic-index-panel`
   - **Screenshots**: `screenshots/backup-overview/light-1366x768@100.png`, `screenshots/restore-wizard-pick-point/light-1366x768@100.png`
   - **Description**: After searching `"buffalo"` and switching to Backup & Restore or Settings, the global header search bar still displays `"buffalo"` and an active clear `×` button.
   - **User impact**: Confusing context bleed; users may think Backup or Settings is filtered by `"buffalo"`.
   - **Recommended correction**: Either hide the global search input on non-search workflows (`backup`, `settings`) or clearly scope it with a subtle placeholder / keep search context strictly tied to search & library browsing.
   - **Relevant source files**: `src/renderer/src/components/Header.tsx`, `src/renderer/src/App.tsx`.
   - **Suggested regression coverage**: Visual/UI check verifying search query preservation when returning from `MediaViewerModal` while avoiding distracting query bleed inside Settings/Backup.

4. **TEST MODE badge styling missing in Backup & Restore header**
   - **Screen**: Backup & Restore (`backup-overview`, `restore-wizard-pick-point`)
   - **Screenshot**: `screenshots/backup-overview/light-1366x768@100.png`
   - **Description**: Heading reads `"Backup & Restore  TEST MODE"` with unstyled plain text next to the title.
   - **User impact**: Low visual clarity separating mode label from the feature name.
   - **Recommended correction**: Style `TEST MODE` as a compact pill badge consistent with the top amber banner.
   - **Relevant source files**: `src/renderer/src/components/BackupRestorePanel.tsx`.
   - **Suggested regression coverage**: Screenshot check in `verify-electron-simulated-gdrive.mjs`.

5. **Recovery key validation timing & missing-handler fallback**
   - **Screen**: Guided Restore Wizard (`restore-step-key`)
   - **Description**: `GuidedRestoreWizard.tsx` validates the recovery key only when clicking _"Check key"_; if `window.api.checkBackupRecoveryKey` is unavailable, lines 198–200 report the key as verified.
   - **User impact**: Silent false-positive validation if the bridge is absent; extra friction requiring an explicit button press before advancing.
   - **Recommended correction**: Fail closed (never report verified if the IPC handler is absent); consider clear inline guidance and optional debounced/on-submit verification.
   - **Relevant source files**: `src/renderer/src/components/backup/GuidedRestoreWizard.tsx` (~195–220, 741, 799).
   - **Suggested regression coverage**: Renderer unit test asserting fail-closed behavior when `checkBackupRecoveryKey` is missing.

---

### P1 / Medium — Accessibility, Contrast & Layout Defects

6. **WCAG AA contrast failures on document type badges & status chips**
   - **Screens**: `home`, `app-menu`, `documents`, `document-preview`, `photos-gallery`, `video-viewer`, `video-recovery`, `restore-wizard-pick-point`
   - **Screenshots**: `screenshots/home/dark-1366x768@100.png`, `screenshots/document-preview/dark-1366x768@100.png`, `screenshots/video-viewer/dark-1366x768@100.png`, `screenshots/restore-wizard-pick-point/light-1366x768@100.png`
   - **Description**: Measured below WCAG AA `4.5:1`:
     - `"DOCX"` badge in dark mode: **2.73:1** (Home), **3.13:1** (Documents).
     - `"PDF"` badge in dark mode: **2.84:1** (Home); light mode: **4.38:1**.
     - `"Unreadable video"` badge in light mode: **4.35:1**.
     - `"Show details"` button in dark mode (`video-viewer`/`video-recovery`): **4.38:1**.
     - Restore wizard step badge `"1"`: **3.30:1** (light), **3.45:1** (dark).
   - **User impact**: Reduced readability for low-vision users and in dark mode.
   - **Recommended correction**: Darken/adjust badge foreground-background token pairs in CSS (e.g., use `#15803d` for white text on completed green step circle; increase lightness/darkness contrast for PDF/DOCX badges in both themes).
   - **Relevant source files**: `src/renderer/src/index.css` / theme CSS variables, `src/renderer/src/components/DocumentsPanel.tsx`, `src/renderer/src/components/backup/GuidedRestoreWizard.tsx`.
   - **Suggested regression coverage**: Automated contrast check in `scripts/audit-visual-inventory.mjs` targeting 0 AA failures.

7. **Photo Viewer toolbar wraps awkwardly onto a second row at 1366×768**
   - **Screen**: Photograph Viewer (`photo-viewer`)
   - **Screenshot**: `screenshots/photo-viewer/dark-1366x768@100.png`
   - **Description**: Twelve buttons crowd the top bar at 1366 px, wrapping `× Close` alone onto a second row.
   - **User impact**: Visually broken header and harder-to-find Close action.
   - **Recommended correction**: Group zoom controls compactly or place `× Close` pinned on the top-right title row (matching standard modal headers), leaving a single tidy action bar below. Also remove duplicate `Fit` text next to the `Fit` button.
   - **Relevant source files**: `src/renderer/src/components/MediaViewerModal.tsx`.
   - **Suggested regression coverage**: Geometry check verifying single-row toolbar and right-aligned Close button at 1280×720 and 1366×768.

8. **Missing accessible name on `documents-classify-start-btn`**
   - **Screens**: `documents`, `document-preview`
   - **Screenshot**: `screenshots/document-preview/light-1366x768@100.png`
   - **Description**: `documents-classify-start-btn` lacks an accessible name when rendered.
   - **Recommended correction**: Ensure visible text or explicit `aria-label` is always set.
   - **Relevant source files**: `src/renderer/src/components/DocumentsPanel.tsx`.
   - **Suggested regression coverage**: Visual inventory a11y scan.

9. **Small interactive targets (<24 px) across inputs, selects, and micro-buttons**
   - **Screens**: `home`, `people-and-pets`, `identity-detail`, `life-story-timeline`, `life-story-milestones`, `photos-gallery`
   - **Description**: 46 unique findings including `home-search-input` height `19px`, `people-sort-select` `20px`, `life-story-grouping-select` `23px`, `photo-card-menu-btn-*` `27x23px`, checkboxes `13x13px` (wrap checkboxes in padded `<label>` hit targets).
   - **User impact**: Harder clicking/tapping, especially at 100% scaling on trackpads or for users with motor impairments.
   - **Recommended correction**: Set `min-height: 28px–32px` (or `24px` minimum) for inputs/selects/icon buttons and wrap `13x13` checkboxes in generous clickable `<label>` containers.
   - **Relevant source files**: `src/renderer/src/index.css`, `src/renderer/src/components/home/HomeSearchBar.tsx`, `src/renderer/src/components/PhotosPanel.tsx`.
   - **Suggested regression coverage**: Re-run `scripts/audit-visual-inventory.mjs` target-size check.

10. **Mid-extension filename wrapping in Document Preview**
    - **Screen**: Document Detail Preview (`document-preview`)
    - **Screenshot**: `screenshots/document-preview/light-1366x768@100.png`
    - **Description**: `family_warranty_summary.docx` wraps as `family_warranty_summary.d` / `ocx`.
    - **User impact**: Looks broken and makes file types harder to scan.
    - **Recommended correction**: Use `overflow-wrap: anywhere` only on stems or `text-overflow: ellipsis` with a full `title` tooltip, preserving file extension legibility.
    - **Relevant source files**: `src/renderer/src/components/DocumentsPanel.tsx`, CSS `.documents-row-title`.

11. **Multiple competing banners on Documents & unrelated banner on Unified Search**
    - **Screens**: `documents`, `document-preview`, `unified-search-results`
    - **Screenshots**: `screenshots/document-preview/light-1366x768@100.png`, `screenshots/unified-search-results/light-1366x768@100.png`
    - **Description**: `"Pictures inside documents — Scan all pictures (3 remaining)"` appears above `"Make 3 documents searchable"` on Documents, and also renders inside Unified Search results for `"buffalo"` photos.
    - **User impact**: Visual clutter and confusing setup prompts unrelated to the user's current search.
    - **Recommended correction**: Suppress the document-pictures scan banner on unrelated search results, and combine document preparation into one calm setup card (keeping per-document _Re-extract / Run OCR / Reclassify_ tucked under a secondary _"More actions"_ or _"Details"_ toggle once completed).
    - **Relevant source files**: `src/renderer/src/components/DocumentsPanel.tsx`, `src/renderer/src/components/UnifiedSearchPanel.tsx`.

---

### P2 / Medium — Plain-Language Terminology & Visual Polish

12. **User-facing technical terms on normal screens**
    - **Screens & occurrences** (from `findings.json` + source grep):
      - `photos-filters`: `dimensions`, `catalog` (`PhotoMetadataFilterPanel.tsx:273,720`).
      - `document-preview`: `inference`, `OCR (5)` (`DocumentsPanel.tsx:48,69,107,1185,1405-1412,1543,1594,1856-1917`).
      - `duplicate-review`: `SHA-256 (2)` (`DuplicateReviewPanel.tsx:415,687-702`).
      - `backup-overview` / `settings-backup` / `restore-wizard-*`: `catalog (5)` (`BackupRestorePanel.tsx:179,2464,2536,2770,2800,2836-2842,3598,4175`, `backup-utils.ts:425,441,524`).
      - `PhotosSearchBar.tsx:723,730,751`: `"semantic match"`, `"Partial results — N unindexed"`, `"AI multimodal embedding"`.
      - `PhotosPanel.tsx:1635,1720,2058,2479,2525,2538,2831-2902`: `"catalog catch-up"`, `"Saved to database; awaiting journal finalization"`, `"Similarity Score"`, `"Display/Encoded Dimensions"`, `"Verified Content Hash"`.
      - `SemanticIndexPanel.tsx` (in Settings → Advanced, acceptable for technical details, **but renders literal markdown backticks** `` `Xenova/clip-vit-base-patch32@6b7c5237` `` and `` `clip_vit_b32_224_bicubic_center_rgb_v1` `` — screenshot `screenshots/semantic-index-panel/light-1366x768@100.png`!).
    - **Recommended correction**: Replace normal-screen jargon with plain English (e.g., _"file fingerprint"_ / _"exact match verified"_, _"library index"_ or omit _"catalog"_, _"read text in scans"_ instead of _"OCR"_, _"how closely it matches"_ instead of _"similarity score"_). Keep exact technical IDs inside Advanced / _"Show details"_ and render code identifiers with `<code>` instead of literal backticks.

13. **Named identities with 0 photos sort ahead of rich photo cards in People & Pets**
    - **Screen**: People & Pets (`people-and-pets`)
    - **Screenshot**: `screenshots/people-and-pets/light-1366x768@100.png`
    - **Description**: Empty placeholder cards (`Buster`, `Elena` with `0 photos`) appear first as large grey boxes before all real portrait/pet cards. Also note: bison image was labeled `"Cow · 3 photos"` by the detector classifier (low-severity label limitation).
    - **Recommended correction**: Either sort cards with photos ahead of 0-photo manual profiles or make empty-profile placeholders more compact and clearly labeled (_"No photos matched yet"_).

14. **PDF thumbnails appear pale/pinkish and faint in Documents gallery**
    - **Screen**: Documents (`documents`, `document-preview`)
    - **Screenshot**: `screenshots/document-preview/light-1366x768@100.png`
    - **Description**: PDF cards render tiny faint text on a washed-out blush background while DOCX uses crisp light-blue border styling (with low-contrast `DOCX` label).
    - **Recommended correction**: Give PDF previews a clean neutral white page sheet with subtle red accent tag meeting AA contrast.

15. **Missing dedicated About / Storage views**
    - **Observation**: No dedicated `About` or `Storage` screen exists (version is only in the sidebar footer; storage sizes appear inside Backup & Restore). Not a blocker, but note as optional Batch B decision if Ron wants simple disk-usage visibility.

---

## 2. Explicit Assessment of Ron's Previous Usability Concerns

| Concern                                     | Current Status                                                                                                                                                                                  | Evidence / Action for Batch B                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| People & Pets as default landing page       | **NOT default** (`Home` is default in `useAppPreferences.ts`; `startupPage` supports choosing `people` or `last_visited`)                                                                       | Decide explicitly in Batch B whether to switch default landing to `people` after setup or keep `Home` with prominent People row.       |
| Identity cards look clickable               | **Confirmed real `<button>` (`PeopleCard.tsx`)**; visual layout clean in `people-and-pets/light-1366x768@100.png`                                                                               | Add subtle hover elevation / cursor polish if desired; empty 0-photo placeholders look flat.                                           |
| Duplicate naming / duplicate identities     | **Guard exists** (`lookupDuplicateNamedIdentity` in `people-utils.ts:72` + `DuplicateNameDialog`)                                                                                               | Gap: `GuidedNamingModal` has no self-check; lookup capped at 200 items with silent in-memory fallback on error. Tighten in Batch B.    |
| Recognized names in individual photo viewer | **Present & working** (`viewer-toggle-names-btn`, `viewer-recognized-names-strip` in `MediaViewerModal.tsx:1146,1272`; screenshot `photo-viewer/dark-1366x768@100.png`)                         | Fix toolbar wrap; consider extending recognized names strip to videos too if desired.                                                  |
| Technical model terminology                 | **Present on normal screens** (`catalog`, `OCR`, `SHA-256`, `dimensions`, `inference`, `semantic`, `embedding`)                                                                                 | Plain-language pass listed in item #12 above.                                                                                          |
| Confusing document preparation buttons      | **Setup card hides `Make searchable` when done**, **but** per-document `Re-extract Text`, `Run OCR`, `Reclassify` always show under `Open document` (`document-preview/light-1366x768@100.png`) | Tuck reprocessing actions into secondary menu / collapsed _"More actions"_ once a document is ready.                                   |
| Misleading `Partial` status                 | **Bare word appears** in `PhotosSearchBar.tsx:730` (_"Partial results — N unindexed"_) and `doc-semantic-partial-<id>` badge (`DocumentsPanel.tsx:1191`)                                        | Replace with explicit counts & plain-language action (_"X of Y checked — finish preparing to search the rest"_).                       |
| Google Drive backup UX regressions          | **Regressed relative to `origin/feat/backup-restore-ux` (PR #20)**                                                                                                                              | See Section 3 selective recovery plan below.                                                                                           |
| Contradictory backup messages               | **CONFIRMED visually** in `backup-overview/light-1366x768@100.png`                                                                                                                              | Top priority fix (item #1).                                                                                                            |
| Recovery key validation timing              | **Button-only**, plus false-positive if `checkBackupRecoveryKey` is missing                                                                                                                     | Fix fail-closed behavior & UX in item #5.                                                                                              |
| Unclear completion messages                 | **Mixed** on `backup-overview` (green _"completed"_ + _"Not yet verified"_); clear on `scan-completion-card`                                                                                    | Unify completion wording across Backup, Scan, and Restore.                                                                             |
| Sidebar complexity                          | **Clean (7 items + Settings)**; `All Files`, `Backup`, `Duplicate review` live in header menu / Settings                                                                                        | Keep lean; consider whether Ron wants direct Backup link or clear Home status bar prominence (Home already has `HomeBackupStatusBar`). |
| Duplicate selection indicators              | Groups use `selected` CSS + `aria-current`; preferred copy uses Star badge (`DuplicateReviewPanel.tsx:281-298,531`)                                                                             | Add clearer visual/text active indicator and `aria-pressed` where helpful.                                                             |

---

## 3. Selective Recovery Plan from PR #20 (`origin/feat/backup-restore-ux`)

HEAD (`feat/final-desktop-completion`) contains newer hardening (repository identity binding, strict snapshot ID validation, symlink/junction containment, USB discovery, 8-step guided restore wizard) that `origin/feat/backup-restore-ux` (tip `6b2aa8e`, 2026-12-05) lacks. **Do NOT merge the obsolete branch.** Selectively port only these verified UX improvements:

1. **`0012a06` — Verified-backup receipts**: concise receipt summary (`backup-receipt-chooser`) and one-click _"Back up here"_ for saved verified destinations.
2. **`b367c94` / `a1088ab` — Automatic recovery-key file exclusion**: actually exclude exported recovery-key files during backup copy preparation (currently HEAD only shows an informational sentence at `BackupRestorePanel.tsx:2822`).
3. **`334fc7b` — Guided Google Drive connection failure help**: actionable plain-language recovery steps and reconnect guidance.
4. **`5929a6a` / `522b0c6` / `6b2aa8e` — Exit-flow reassurance & Drive folder-name collision check**: add _"You can leave this page while saving runs. Keep Personal Vault open."_ and Drive folder collision detection with suggested alternative name (`separateFolderCollision`).

Inspect exact patches via `git show <sha>` before porting.

---

## 4. Prioritized Batch B Implementation Checklist

- [ ] **B1 (P0)**: Reconcile Backup & Restore overview status model (eliminate contradictory verified/unverified/locked-count messages; style `TEST MODE` badge; clear/hide header search query in Backup/Settings).
- [ ] **B2 (P0)**: Selectively port PR #20 UX improvements (`0012a06`, `b367c94`/`a1088ab`, `334fc7b`, `5929a6a`/`522b0c6`/`6b2aa8e`) into current hardened Backup/Restore.
- [ ] **B3 (P0)**: Fix `GuidedRestoreWizard` fail-closed recovery key validation; add accessible names to 9 unlabeled buttons on `backup-overview` and `documents-classify-start-btn`.
- [ ] **B4 (P1)**: Fix WCAG AA contrast failures (`PDF`/`DOCX` badges light & dark, `Unreadable video`, dark-mode `Show details`, restore step `"1"` circle).
- [ ] **B5 (P1)**: Fix `MediaViewerModal` single-row/header toolbar layout so `× Close` never wraps alone at 1366×768 or 1280×720.
- [ ] **B6 (P1)**: Consolidate Documents preparation banners, suppress unrelated document-scan banner on photo search results, tuck per-document reprocessing actions behind secondary disclosure when complete, fix mid-extension filename wrapping, improve PDF thumbnail styling.
- [ ] **B7 (P1)**: Replace bare `Partial` status and user-facing technical terms (`catalog`, `SHA-256`, `OCR`, `dimensions`, `inference`, `semantic`, `embedding`) with plain language; remove literal backticks in `SemanticIndexPanel.tsx`.
- [ ] **B8 (P1)**: Address small target sizes (<24 px) for search input, selects, icon buttons, and checkbox label wrappers.
- [ ] **B9 (P2)**: Harden `lookupDuplicateNamedIdentity` (remove silent 200-item cap / add `GuidedNamingModal` guard); evaluate sorting 0-photo manual profiles below photo-backed cards in People & Pets; confirm desired default landing page (`Home` vs `People & Pets`).
- [ ] **B10 (P2)**: Fix the 1 remaining blocked screen selector (`all-files`) in `scripts/audit-visual-inventory.mjs`, filter expected modal-backdrop overlaps from geometry check, and re-run the full matrix to verify 0 high/medium regressions with before-and-after screenshots.
