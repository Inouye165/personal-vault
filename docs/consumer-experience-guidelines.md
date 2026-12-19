# Personal Vault — Consumer Experience Guidelines

This document is the ongoing usability standard for Personal Vault. Every new feature and UI change must preserve these standards.

## 1. Audience & Product Goals

Personal Vault is designed for ordinary people who want to find, organize, and enjoy personal photographs, videos, and documents without understanding:

- Artificial intelligence, embeddings, models, or semantic search
- Indexing pipelines, workers, or inference providers
- SQLite catalogs or database schemas

Every screen should make seven questions immediately answerable:

1. **Where am I?** (clear heading and active navigation state)
2. **What can I do here?** (content-first controls, plain labels)
3. **What is happening?** (calm, honest live status when work runs)
4. **What has already been completed?** (real counts, unmistakable completion)
5. **Are my files safe?** (originals stay unchanged; honest vault/backup coverage)
6. **What should I do next?** (one primary action when action is needed)
7. **Can I continue using the application?** (never block browsing for optional setup)

## 2. Plain Language & Pluralization

Use everyday phrasing throughout ordinary views. Keep technical terminology in **Settings → Advanced** or collapsed **Details** disclosures.

| Ordinary label                 | Technical equivalent (Advanced/Details only)        |
| ------------------------------ | --------------------------------------------------- |
| Find photos by description     | CLIP, semantic index, embeddings, vector search     |
| Recognize people and pets      | YuNet, SFace, RT-DETR, DINOv2, inference provider   |
| Search inside documents        | BGE, document embeddings, chunk ranking             |
| Read text in scanned documents | OCR, Tesseract, traineddata                         |
| Albums                         | Collections (database/IPC term retained internally) |
| Search files                   | Model files / weights                               |
| Prepare library                | Indexing / worker pool                              |

Always use correct singular and plural wording via the shared `formatCount` helper (e.g., `1 video`, `2 videos`, `1 photo`, `2 photos`, `1 document`, `1 item`).

## 3. Navigation Structure

Keep navigation simple, predictable, and free of duplicate paths:

- **Primary**: `Home`, `Photos`, `People & Pets`, `Documents`
- **Secondary**: `Favorites`, `Albums`
- **Bottom**: `Settings`

Secondary utilities such as **Browse all files** live inside the App `…` menu and Settings rather than competing with the global search field on Home. **Backup & Restore** opens from Settings or the Home protection status bar.

Restore scroll position when returning from full-size photo/video viewing, Memory galleries, or a Person/Pet gallery. Maintain predictable Back navigation and preserve the configurable startup page.

## 4. First-Run Guided Setup

When no library sources are connected and onboarding has not been completed or skipped:

1. **Welcome**: Plain-language value statement, `[ Add photos and documents ]`, `[ Restore from a backup ]`, `"Your original files stay unchanged."`, and a quiet `"Explore first"` option. No disabled search fields, technical settings, or administrative warnings.
2. **Choose folders**: Multi-folder picker with familiar folder names, full paths available as secondary detail, non-destructive `Remove` per folder, duplicate/overlapping handling, and rejection of app-internal directories (`"Choose the sample photos and documents folder instead."` in TEST MODE).
3. **Choose helpful features**: One unified opt-in screen for all four optional features (`Find photos by description`, `Recognize people and pets`, `Search inside documents`, `Read text in scanned documents`). Show accurate download sizes in familiar units (MB/GB) — `0 MB` / `"Ready on this computer"` when compatible local files already exist. Explain that processing stays local on the user's computer.
4. **Getting your library ready**: Real measured counts (`✓ 26 photos found`, `✓ 1 video found`, `✓ 3 documents found`), honest indeterminate progress when totals are unknown, pause/resume/cancel where supported, and `[ Start browsing ]` as soon as usable content is cataloged.
5. **Your library is ready**: Unmistakable completion message distinguishing file discovery from background optional features or failed optional features. Never imply vault copying or backup occurred unless verified. Do not show Step 5 to users who already clicked `[ Start browsing ]`.

Choices persist across restarts and are never repeatedly forced after completion or skipping.

## 5. Everyday Home Hierarchy

Home is for enjoying and finding personal content, never an administrative dashboard:

1. **Search**: One prominent `"Search your library"` input with truthful capability hints and deterministic People & Pets name lookup.
2. **Quiet status**: Consolidated `FeatureStatusBanner` only when authorized background work is running or an optional feature failed.
3. **People & Pets**: Circular portraits with readable names, pinned/frequent ordering, horizontal scroll, and `See all`. When enabled with zero named profiles, show `"Recognize anyone?"` with `[ Add names ]`. When skipped or disabled, omit the invitation. Never show hidden/ignored identities.
4. **Your photos**: One unified responsive photographic grid (photos + real video preview thumbnails with play icon and duration). Default ordering is `Recently added` (catalog addition timestamp) with optional `Date taken` sorting when capture dates exist. Never fabricate capture dates from filesystem timestamps. Omit `"unknown capture date"` counts and filenames under Home tiles.
5. **Memories**: Distinct, evidence-based cards without repeating identical small sets of photos already shown in adjacent cards. Omit when insufficient content exists. Dismissible and toggleable in Settings.
6. **Recent documents**: Compact cards with real previews, readable filenames, file-type badges, and consistent open behavior. Respects privacy toggles; omitted when empty.
7. **Protection status**: Calm, truthful status row opening Backup & Restore directly (`"Backed up today"`, `"Backup in progress"`, `"New files are waiting for backup"`, `"Set up a backup"`, `"Your backup needs attention"`). Never describe a catalog-only library as protected.

## 6. Unified Feature Readiness & Error Communication

All views (Home, Photos, Documents, Settings) share one 8-state readiness model:

- `not_enabled`
- `ready_to_enable`
- `downloading`
- `preparing`
- `available`
- `temporarily_unavailable`
- `failed_action_required`
- `completed_with_skipped`

Rules for failure messages:

- Reassure the user that photos and documents remain safe and browsable.
- Explain the specific failure category honestly — **never** tell users to check their internet connection unless a genuine network error occurred.
- Consolidate multiple optional search failures into one calm message with `[ Try again ]` and `[ Details ]`.
- Keep raw errors, paths, and diagnostics inside `Details` or **Settings → Advanced**.
- Retry transient failures automatically with bounded retries and backoff; never auto-retry permanent, unsupported, integrity, containment, or user-disabled states.

## 7. Settings Organization

Settings is organized into six clear categories:

1. **General**: Theme, startup page, Home display toggles, restore hidden memories, library cleanup tools.
2. **Photos and documents**: Connected folders (add / non-destructive remove), managed vault access, and TEST MODE-only test file tools.
3. **Search and recognition**: Unified controls, readiness, and recovery for all four optional features.
4. **Backup and restore**: Truthful protection status and direct link to Backup & Restore.
5. **Privacy**: Local processing info, recognition preferences, hidden individuals, guarded removal of derived recognition data.
6. **Advanced**: Model management, offline folder imports, execution provider, technical diagnostics, and detailed errors.

## 8. Source Preservation, Vault Copies & Backups

Always distinguish three separate concepts clearly:

- **Originals**: Files in the user's connected folders. Read-only, never moved, altered, or deleted automatically.
- **Managed vault copies**: Hash-verified copies stored inside the Personal Vault folder.
- **Backups**: Encrypted, verified snapshots saved to a separate destination drive or cloud account.

## 9. TEST MODE Isolation & Contamination Prevention

- Never allow Personal Vault to scan its own executable, resources, profile, catalog DB, thumbnail cache, logs, models, or backup directories.
- Reject selecting the root of a TEST MODE environment as a photo source and instruct: `"Choose the sample photos and documents folder instead."`
- Provide TEST MODE-only actions (`Use sample photos and documents`, `Add test files`, `Open test photos folder`) that keep all files strictly inside the isolated test root and verify SHA-256 hashes on any user-confirmed copied test files.
- Never render test-only controls in production builds.

## 10. Visual Design, Responsive Layout & Accessibility

- Use spacious, content-driven layouts up to `1840px` wide so large monitors display meaningful photographic rows without awkward narrow columns.
- Maintain readable base typography (`15px`), strong Light and Dark theme contrast, comfortable pointer targets (`>= 32px` compact, `>= 40px` primary), and visible keyboard focus rings.
- Verify no horizontal overflow, clipping, or broken alignment at `1024×768`, `1280×720`, `1366×768`, `1440×900`, `1920×1080`, and `2560×1440`, plus Windows scaling at 100%, 125%, and 150%.
- Never rely on color alone to communicate status or errors.
- Test keyboard-only onboarding, focus trapping in dialogs, Escape-to-close, and focus restoration.

## 11. Usability Regression Check for Every New Feature

Before merging any feature:

- Can a first-time user complete the task without documentation?
- Does it add unnecessary buttons, warnings, or jargon to ordinary views?
- Does it respect existing opt-in, privacy, and skip choices?
- Does it stay accurate across restarts and partial/failed states?
- Does it work cleanly in both themes, narrow and wide windows, Windows scaling equivalents (100%, 125%, 150%), and with the keyboard?
- Have all affected rows of the [Consumer UX Acceptance Matrix](consumer-ux-acceptance-matrix.md) been reviewed and verified with automated tests?


## 10. Guided Backup, Recovery Key & Safe Restore UX

- Always distinguish **uploading/copying**, **verifying**, and **complete and verified**. Never render a green verified badge while verification is still running.
- Use `RecoveryKeySetupCard` for first-time encrypted backups (plain-language why/when/lost/storage, Generate key, Copy key, Save key file outside scanned folders, typo hints, and explicit confirmation checkbox). Never log recovery keys or include them in diagnostic output.
- Provide the 8-step **Guided Restore** wizard (`Find backup → Connect → Recovery point → Recovery key → Save to → Review → Restore → Done`) with pre-restore key validation and isolated target folders so existing libraries and original files are never overwritten.
- Offer accessible `?` `HelpPill` inline explanations for unfamiliar terms (keyboard-toggleable, dismissed with `Escape` or outside click).
- Express backup sizes and speed limits in familiar units (`KB`, `MB`, `GB`, `TB`, `MB/s`), never `KiB`/`MiB`/`GiB` or `NAS` jargon in ordinary setup.

## 11. Continuous PR Regression Protection

- `.github/workflows/pr-verify-windows.yml` runs on pull requests to `main` with `contents: read` (never publishing releases or accessing real Google accounts), verifying `build`, `typecheck`, `lint`, `npm test`, `build:unpack`, `smoke:built`, `smoke:unpacked`, and deterministic unpacked Electron verifiers (`consumer-ux`, `home`, `backup`, `recovery`, `simulated-gdrive`, `documents`, `unified-search`).
- Model-weight-dependent verifiers (`verify:people-pets:unpacked`, `verify:documents-setup:unpacked`) run explicitly when pre-downloaded caches are present and log clearly when skipped on clean CI runners.
