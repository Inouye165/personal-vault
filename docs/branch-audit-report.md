# Outstanding Development Branches & PR Audit Report

**Audit date:** 2026-12-19  
**Audit scope:** Strictly read-only inspection of `D:\workspace\pv-people-and-pets` (all local branches, remote branches, linked worktrees, GitHub PRs `#1`–`#30`), plus read-only legacy `D:\organizer` worktree/branches.  
**Reference commits:**
- `origin/main`: `312c0bb` (Merge pull request `#29` from `Inouye165/fix/windows-short-path-containment`)
- Local `main` (`D:\workspace\personal-vault`): `b2da4c4` (68 commits behind `origin/main`)
- Active development branch (`feat/people-and-pets`, PR `#30`): `6896c49` (after Step 1 Backup & Restore recovery from `feat/backup-restore-ux`)

No branches, worktrees, or prior trial environments were deleted or merged during this audit.

---

## Summary of Key Findings

1. **Previously approved Backup & Restore UX (`feat/backup-restore-ux`, PR `#20`, `6b2aa8e`) was STILL OPEN and unmerged into `origin/main`.**  
   - **Action taken:** Selectively recovered into `feat/people-and-pets` while preserving all newer Batch A / `AUD-22` / local encryption / containment / TEST MODE / `SimulatedGoogleDriveService` protections (see [backup-restore-recovery-comparison.md](backup-restore-recovery-comparison.md)).
2. **All other code feature branches from `Inouye165/personal-vault` are already in `origin/main` or patch-equivalent:**
   - `chore/local-closeout-combined-trial` (`c74dd5f`) has the **exact same `git patch-id`** (`bb1a3b1f27cee3c9596f2eefdd73bb931c50e3a0`) as `feat/verified-bulk-import` (`8cbaaf1`), merged in PR `#19`.
   - `feat/verified-local-backup-restore` (PR `#16`) was closed unmerged and superseded by `feat/local-backup-restore-win` (PR `#17`, merged).
   - `origin/feat/photo-search-first-run` (`1a22425`) is already an ancestor of `origin/main` (PR `#4`, merged).
   - `feat/people-and-pets-stage-1` (`507852f`) is already an ancestor of `feat/people-and-pets` (PR `#30`).
3. **Two unmerged docs-only TODO idea branches remain:**
   - `docs/home-network-access` (`e7fee18`): 6-line `TODO.md` note capturing an opt-in paired home-network browser view idea (Mac/iPhone read-only browsing).
   - `docs/video-verification-and-repair` (`d3726b6`): 8-line `TODO.md` note tracking post-import video playback verification and on-device damaged-video repair.
4. **Legacy `D:\organizer` branches (`24` local branches):** Represent pre-split Stages 1–7B and early prototypes. Auto-updater (`feat/windows-release-updater`, `809b0b8`) was later re-implemented in `origin/main` via PR `#8` (`d72a495`, `eb8b1af`) and PR `#24` (`6c24e45`).

---

## Full Branch & PR Inventory (`Inouye165/personal-vault`)

| Branch | Tip | PR | Status vs `origin/main` (`312c0bb`) | In `feat/people-and-pets`? | Intended Functionality | Missing Code / Tests | Recommended Disposition |
|---|---|---|---|---|---|---|---|
| `feat/backup-restore-ux` | `6b2aa8e` | `#20` (OPEN) | `+11 / -58` (NOT ancestor) | **Recovered in this assignment** (selective, preserving Batch A/`AUD-22`/TEST MODE) | Guided Drive/USB/local backup & restore UX, recovery-key setup/check, USB discovery, freshness tracking, `HelpPill` | Reconciled in `docs/backup-restore-recovery-comparison.md` + `tests/main/backup-recovered-features.test.ts` + `tests/renderer/backup-recovery-wizard-ux.test.tsx` | Keep branch read-only for history; close PR `#20` as superseded once PR `#30` merges (or after Ron reviews) |
| `feat/people-and-pets` | `6896c49`+ | `#30` (OPEN) | Active PR branch | Active branch | People & Pets Stages 1–5 + recovered Backup & Restore UX + Stage 5 naming/learning fix + CI gates | Active work in progress (this assignment) | Push logical commits; merge only after Ron approves |
| `feat/people-and-pets-stage-1` | `507852f` | — | `+1 / -0` (NOT ancestor) | **YES** (ancestor of `HEAD`) | Stage 1 research, feasibility spike, `docs/people-and-pets-stage-1-plan.md` | None (carried into PR `#30`) | Retain branch until PR `#30` merges |
| `chore/local-closeout-combined-trial` | `c74dd5f` | — | `+1 / -65` (NOT ancestor) | **YES** (exact patch-id match with PR `#19`) | Bulk import across catalog (local combined trial) | None — identical `patch-id` `bb1a3b1f27cee3c9596f2eefdd73bb931c50e3a0` to `8cbaaf1` | Superseded; keep read-only |
| `docs/home-network-access` | `e7fee18` | — | `+1 / -97` (NOT ancestor) | **NO** (6-line `TODO.md` note only) | Opt-in home-network read-only browser view idea for Mac/iPhone | Future idea only (no code/tests) | Carry note into backlog/TODO if desired; do not merge old branch |
| `docs/video-verification-and-repair` | `d3726b6` | — | `+1 / -70` (NOT ancestor) | **NO** (8-line `TODO.md` note only) | Post-import video frame/audio decode verification & damaged-video repair | Follow-up feature idea (no code/tests) | Candidate post-Stage 5 enhancement; track in backlog |
| `fix/windows-short-path-containment` | `ac6ba8c` | `#29` (MERGED) | Ancestor | **YES** | Windows 8.3 short-path canonicalization in containment checks | None | Merged |
| `feat/isolated-test-mode-environment` | `8ed4406` | `#28` (MERGED) | Ancestor | **YES** | Fail-closed isolated TEST MODE & lenient thumbnail recovery | None | Merged |
| `fix/ci-empty-tags-file` | `54a8958` | `#27` (MERGED) | Ancestor | **YES** | Empty `existing-tags.txt` handling in Release CI | None | Merged |
| `fix/release-workflow-gate` | `72c03fa` | `#26` (MERGED) | Ancestor | **YES** | Temporarily narrowed release gate for `v0.1.1` (later restored in PR `#28`) | Addressed by PR `#28` + new PR CI workflow | Merged / superseded |
| `fix/ci-vcredist-authenticode` | `d69c16a` | `#25` (MERGED) | Ancestor | **YES** | VC++ redistributable Authenticode check under `pwsh` | None | Merged |
| `feat/auto-release-github-updater` | `6c24e45` | `#24` (MERGED) | Ancestor | **YES** | Automated Windows GitHub Releases & in-app update feed | None | Merged |
| `fix/batch-a-backup-integrity` | `d4ba668` | `#23` (MERGED) | Ancestor | **YES** | Batch A Backup Integrity, `AUD-22`, local encryption, `AUD-24` | None (all protections preserved) | Merged |
| `fix/trial-word-ocr-and-search-ux` | `cb8932e` | `#22` (MERGED) | Ancestor | **YES** | Word image OCR, plain search exceptions, Smart Search defaults | None | Merged |
| `feat/documents-friendly-ui` | `c492261` | `#21` (MERGED) | Ancestor | **YES** | Documents gallery, automatic PDF covers, text previews | None | Merged |
| `feat/verified-bulk-import` | `8cbaaf1` | `#19` (MERGED) | Ancestor | **YES** | Verified bulk Import all across catalog | None | Merged |
| `feat/thumbnail-vault-first-viewing` | `665e786` | `#18` (MERGED) | Ancestor | **YES** | Prefer verified vault copies for thumbnails and viewing | None | Merged |
| `feat/local-backup-restore-win` | `b2da4c4` | `#17` (MERGED) | Ancestor | **YES** | Verified Windows local destination picker, summary, offline restore | None | Merged |
| `feat/verified-local-backup-restore` | — | `#16` (CLOSED) | Closed unmerged | Superseded by `#17` | Earlier local backup/restore PR | Superseded by PR `#17` + `#23` + recovered `#20` | Closed |
| `fix/startup-robustness-and-release-docs` | `ec00e50` | `#15` (MERGED) | Ancestor | **YES** | Fatal startup error surfacing & Windows release safeguards | None | Merged |
| `feat/photo-viewer-and-video-playback` | `55b80b7` | `#14` (MERGED) | Ancestor | **YES** | Full-size photo viewer and content-based video playback | None | Merged |
| `fix/photo-format-diagnostics` | `9baf501` | `#13` (MERGED) | Ancestor | **YES** | Mislabeled photo detection & embedded Photoshop previews | None | Merged |
| `feat/catalog-metadata-repair` | `4fba09e` | `#11` (MERGED) | Ancestor | **YES** | Existing photo catalog metadata & visual index repair | None | Merged |
| `feat/responsive-photo-thumbnails` | `cbeefab` | `#10` (MERGED) | Ancestor | **YES** | Background thumbnail prep & scroll prefetch | None | Merged |
| `fix/release-publish-override` | — | `#9` (MERGED) | Ancestor | **YES** | Replace `publish` array in `build-release` | None | Merged |
| `feat/windows-app-updates` | — | `#8` (MERGED) | Ancestor | **YES** | Windows in-app updates & restart guidance | None | Merged |
| `feat/photos-grid-search-results` | — | `#7` (MERGED) | Ancestor | **YES** | Show photo search results in normal grid | None | Merged |
| `fix/photo-search-timeout-during-indexing` | `fab3c10` | `#6` (MERGED) | Ancestor | **YES** | Fix photo search timeouts during indexing | None | Merged |
| `feat/metadata-aware-photo-search` | `1bca8f4` | `#5` (MERGED) | Ancestor | **YES** | Metadata-aware photo search & vault copy verification | None | Merged |
| `origin/feat/photo-search-first-run` | `1a22425` | `#4` (MERGED) | Ancestor | **YES** | First-run Turn on photo search panel | None (stale remote branch ref) | Merged |
| `chore/windows-closeout` | `4ae4d33` | `#3` (MERGED) | Ancestor | **YES** | Windows closeout & Stage 8 readiness | None | Merged |
| `feat/ui-modernization-themes` | — | `#2` (MERGED) | Ancestor | **YES** | Design tokens, Light/Dark Appearance menu, Top results | None | Merged |
| `feat/photos-onboarding-ux` | — | `#1` (MERGED) | Ancestor | **YES** | Add photos and Enable photo search onboarding UX | None | Merged |

---

## Capability-Area Verification Matrix

| Capability | In `origin/main` (`312c0bb`) | In `feat/people-and-pets` | Notes |
|---|---|---|---|
| Backup & recovery (local/encrypted, Batch A/`AUD-22`) | YES | YES | Preserved intact |
| Friendly Drive/USB backup & guided restore UX (`#20`) | NO (PR `#20` open) | **YES (recovered)** | Selective integration + Migration `27` + Simulated Drive support |
| Google Drive (live OAuth) | Blocked in TEST MODE | Blocked in TEST MODE | Safe simulated provider active in TEST MODE |
| USB drive auto-discovery & device-identity check | NO | **YES (recovered)** | `listUsbDrives` + `location-info.ts` |
| Photo import & verified bulk import | YES (PR `#17`, `#19`) | YES | `chore/local-closeout-combined-trial` is exact duplicate |
| File hash verification & containment | YES (PR `#23`, `#28`, `#29`) | YES | Windows 8.3 short-path canonicalization included |
| Duplicate detection & similar photos | YES (Stages 3 & 5C) | YES | Included in foundation |
| Video playback (content-based) | YES (PR `#14`) | YES | Post-import decode verification & repair remain future idea (`d3726b6`) |
| Responsive thumbnails & vault-first viewing | YES (PR `#10`, `#18`, `#28`) | YES | Includes lenient PNG/JPEG decode recovery |
| Document search, gallery, PDF covers & Word OCR | YES (PR `#21`, `#22`, `#23`) | YES | Automatic OCR/search setup |
| Unified search (basic photo + document) | YES | YES | Stage 6 natural-language search out of scope |
| Automatic Windows updates & GitHub releases | YES (PR `#8`, `#24`) | YES | Supersedes legacy `D:\organizer` `809b0b8` |
| Consumer usability & onboarding | YES (PR `#1`, `#2`, `#4`, `#21`) | YES (enhanced) | `HelpPill`, 8-step restore wizard, unified tokens |

---

## Legacy `D:\organizer` Repository (Read-Only Reference)

`D:\organizer` holds 24 local branches from earlier Stage 1–7B development (`feat/stage-1-foundation` through `feat/stage-7b-document-extraction`, `feat/heic-support` `6ad5887`, `feat/photos-onboarding-ux` `ba1fa94`, `feat/photos-grid-search-results` `7b4e967`, `feat/ui-modernization-themes` `e50cecb`, `feat/windows-release-updater` `809b0b8`, `fix/packaged-worker-resolution` `c2a832a`, `refactor/pre-stage-7-catalog-search` `ec82d69`). All core capabilities were migrated into `Inouye165/personal-vault` via PRs `#1`–`#29` prior to this assignment. `D:\organizer` remains strictly read-only.

---

## Recommended Sequence for Unrelated Remaining Ideas

1. **Complete & merge PR `#30`** (after Ron tests and approves the fresh Stage 5 + recovered Backup & Restore trial) and close superseded PR `#20`.
2. **Stage 6 — Natural-language cross-library search** (outside current assignment).
3. **Post-import video playback verification & on-device repair** (`docs/video-verification-and-repair`, `d3726b6`).
4. **Stage 7 — Life Story timelines** (outside current assignment).
5. **Opt-in home-network read-only browser access** (`docs/home-network-access`, `e7fee18`).
6. **Note on local `main`:** `D:\workspace\personal-vault` is 68 commits behind `origin/main` (`b2da4c4` vs `312c0bb`). Fast-forward it only when convenient during normal repo maintenance; do not alter it during active branch work.
