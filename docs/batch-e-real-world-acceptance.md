# Personal Vault — Batch E Real-World Acceptance Runbook

This runbook documents the exact **post-engineering, real-world acceptance procedures** that cannot run safely on a developer host or inside `TEST MODE`. All procedures below require explicit authorization from Ron before execution.

> **Batch E Execution Note (Dec 24, 2026):** Section 2 (Windows Sandbox clean install, live empty-cache model downloads, genuine `v0.1.2 → 0.1.3` in-place upgrade, DB migration `24 → 32`, downgrade guard, restore, clean uninstall removing exe + Desktop & Start Menu shortcuts + registry keys after settle while preserving profile/vault/backup, reinstall, and source SHA-256 invariance) and Section 3 (real LibreOffice Draw PDF & Writer DOCX opening, offline-source restore, edited-copy preservation, post-restart reopen, and live-verified unassociated `.docx` app-picker notice) are **PASS** inside isolated environments. Evidence lives under `D:\workspace\pv-final-evidence\batchE\`. User acceptance corrections from Ron's isolated 7,921-photo trial (`D:\workspace\pv-batch-e-photo-trial-20261224`) are resolved and deployed in `0.1.3` (`profile/` backed up & preserved). **v0.1.3 Release Merge Order:** `#31 → #32 → #33 → #34 → #35` into `main` (close superseded PR `#20` without merging), then run manual `workflow_dispatch` on `.github/workflows/release-windows.yml`. **Remaining blockers before publishing `v0.1.3`:** (1) Section 4 live Google Drive OAuth consent with a disposable test account (`PV_GOOGLE_CLIENT_ID` / `PV_GOOGLE_CLIENT_SECRET` not set in host env; simulated Drive verifier passes; kit at `D:\workspace\pv-final-evidence\batchE\gdrive-prep\Launch-Live-GDrive-Acceptance.ps1`), and (2) Windows code-signing decision (signed with post-signing `ffmpeg-manifest.json` regeneration vs unsigned personal-use `v0.1.3`).

> **Important:** Do **not** run production-identity NSIS installers (`appId: com.personalvault.app`) on Ron's daily Windows profile. Do **not** point test runs at live personal photos, original OneDrive libraries, production catalogs, or real backup destinations.

---

## 1. Prerequisites & Code-Signing Checklist

Before building a public or production release installer:

- [ ] **Visual C++ x64 Redistributable (`vc_redist.x64.exe`):** Provisioned via `npm run fetch:vcredist` and verified via `npm run verify:vcredist` (Microsoft Authenticode signature + pinned SHA-256).
- [ ] **FFmpeg & FFprobe 9.1 (GPL-3.0-or-later):** Provisioned via `npm run fetch:ffmpeg` and verified via `npm run verify:ffmpeg` (pinned full SHA-256 constants in `scripts/fetch-ffmpeg-win-x64.mjs`).
- [ ] **Windows Code-Signing Certificate (NOT yet configured):**
  - Currently, `electron-builder` skips signing (`no code signing certificate configured`).
  - For public distribution without Windows SmartScreen warnings, obtain either:
    - An **EV / OV Windows Code Signing Certificate** (or Azure Trusted Signing / SignTool cloud HSM), configured via `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` (or `CSC_LINK` / `CSC_KEY_PASSWORD`) in release secrets.
  - Sign `Personal Vault.exe`, `ffmpeg.exe`, `ffprobe.exe`, and `Personal Vault Setup <version>.exe` with RFC 3161 timestamping (`http://timestamp.digicert.com` or provider equivalent).
  - **CRITICAL — Regenerate `ffmpeg-manifest.json` after signing FFmpeg/FFprobe:** Authenticode-signing modifies `ffmpeg.exe` and `ffprobe.exe` bytes and changes their SHA-256 digests. Because `src/main/services/video/ffmpeg-manager.ts` enforces `ffmpeg-manifest.json` SHA-256 verification fail-closed, bundled video tools will report `integrityVerified: false` / `available: false` unless `ffmpeg-manifest.json` is updated with the signed SHA-256 hashes (and re-verified via the packaged app) **before** building/shipping the final signed installer.
  - Verify signatures with `Get-AuthenticodeSignature <path> | Format-List Status, SignerCertificate`.
- [ ] **Update Feed Credentials / Hosting:**
  - Verify `release-windows.yml` remains `workflow_dispatch`-only until signing & release approval.
  - Use `--feed-provider=github` (public releases) or `--feed-provider=generic` (private HTTPS feed, verified with Windows SChannel `Invoke-WebRequest`).
- [ ] **Live Google Drive OAuth Client Credentials (optional — only if Google Drive backup outside TEST MODE is enabled):**
  - Dedicated OAuth 2.0 Desktop client ID (`drive.file` scope only, minimal permissions).
  - Dedicated disposable Google test account with **zero** personal data before Ron's own account is connected.

---

## 2. Reproducible Disposable Windows VM Installer, Upgrade & Rollback Procedure

**Environment:** Clean Windows 10/11 x64 VM (Hyper-V, Windows Sandbox, or disposable VMware/VirtualBox snapshot) with **no** personal files, **no** production Personal Vault install, and **snapshot taken BEFORE step 1**.

### A. Fresh Installation & Launch

1. Take VM snapshot: `pre-install-clean`.
2. Copy `Personal Vault Setup 0.1.0.exe` and `SHA256SUMS.txt` into `C:\Accept\`.
3. Verify installer hash:
   ```powershell
   Get-FileHash "C:\Accept\Personal Vault Setup 0.1.0.exe" -Algorithm SHA256
   ```
   Confirm it matches the recorded Batch D SHA-256 exactly.
4. Run `Personal Vault Setup 0.1.0.exe` interactively (non-silent, per-user default `%LocalAppData%\Programs\Personal Vault`).
5. Confirm:
   - Installer completes with zero errors and requests **no** unexpected admin elevation.
   - Desktop shortcut (`Personal Vault.lnk`) and Start Menu shortcut exist and point to `%LocalAppData%\Programs\Personal Vault\Personal Vault.exe`.
   - Launch via Start Menu shortcut: app opens cleanly on **People & Pets** (after onboarding), reports version **`0.1.0`**, and displays **no** `TEST MODE` banner.
   - `resources\bin\ffmpeg.exe`, `resources\bin\ffprobe.exe`, `resources\bin\ffmpeg-manifest.json`, `resources\bin\LICENSE`, and `THIRD_PARTY_NOTICES.md` exist.
6. Confirm **no** outbound update requests occur when built with `--feed-provider=none` (`updates.invalid`).

### B. Populated Library & Model Setup

1. Copy a **disposable** mixed-media library (photos with faces/pets, videos including 1 damaged clip, PDF, DOCX) into `C:\Accept\SampleMedia\`.
2. Record baseline SHA-256 manifest of `C:\Accept\SampleMedia\` into `C:\Accept\source-baseline.sha256`.
3. Add `C:\Accept\SampleMedia\` as a source folder and scan.
4. Verify fresh download of People & Pets, Photo Search, Document Search, and OCR models (no manual staging).
5. Name 1 person and 1 pet, favorite 1 photo, create 1 album, and run 1 backup to `C:\Accept\BackupRepo\` with a saved recovery key (`C:\Accept\recovery-key.txt`).
6. Close the app and take VM snapshot: `populated-v0.1.0`.

### C. Upgrade, Migration, Rollback & Preservation

1. Install the next versioned installer (`Personal Vault Setup 0.1.1.exe`) over the existing installation directory **without** uninstalling first.
2. Launch via existing Desktop/Start Menu shortcut:
   - Confirm version updates to `0.1.1`.
   - Confirm catalog migrates cleanly with zero errors.
   - Confirm all named identities, favorites, albums, settings, and backup destination configuration survive intact.
3. **Rollback drill** (never open a newer-schema DB with an older binary!):
   - Revert VM to `populated-v0.1.0` **OR** verify that opening the upgraded DB with an older binary fails safely with `UnsupportedSchemaVersionError` rather than corrupting data.
   - Verify restoring `C:\Accept\BackupRepo\` into a clean profile folder recovers all files, metadata, names, favorites, and albums with 100% SHA-256 match.
4. **Uninstall preservation check:**
   - Uninstall Personal Vault via **Windows Settings → Installed apps**.
   - Confirm `%AppData%\personal-vault\` (catalog, settings, models) and any vault/backup folders are **NOT** silently deleted (`deleteAppDataOnUninstall: false`).
   - Reinstall `Personal Vault Setup 0.1.1.exe`, launch, and confirm the full library returns intact.
5. Re-verify `C:\Accept\SampleMedia\` SHA-256 matches `C:\Accept\source-baseline.sha256` 100% bitwise.

### D. Optional Isolated Update Feed Verification

- Serve an isolated local test feed (`latest.yml`, `Personal Vault Setup 0.1.2.exe`, `.blockmap`) inside the VM using `scripts/verify-updater-windows.mjs` (uses `com.personalvault.updatertest` identity).
- Confirm update prompt appears, **Later** keeps `0.1.1`, **Update now** waits for active work, downloads, installs, and relaunches `0.1.2`.
- Confirm interrupted/offline update leaves `0.1.1` usable and retryable.

---

## 3. Real External PDF & DOCX Application Launch Procedure

Inside the disposable Windows VM (with Adobe Acrobat Reader / Microsoft Edge for PDF and Microsoft Word / LibreOffice Writer for DOCX):

1. Ensure the catalog contains an imported PDF and DOCX in the vault, then **rename or disconnect** `C:\Accept\SampleMedia\` so original paths are unavailable.
2. Open **Documents**, select the restored PDF, and click **Open file**:
   - Confirm the OS default PDF viewer opens the staged copy successfully and renders readable pages.
   - Confirm the staged file under `%AppData%\personal-vault\temp-doc-open\` is marked **read-only** (`IsReadOnly = True`) and matches the vault copy SHA-256.
3. Repeat for the restored DOCX in Word / LibreOffice Writer.
4. Simulate an external edit: copy/remove read-only attribute on the staged file, modify it, save, close, and click **Open file** again in Personal Vault:
   - Confirm Personal Vault **preserves** the externally edited copy untouched and opens a fresh read-only copy (e.g. `*-2.pdf`).
5. Restart Personal Vault and repeat PDF + DOCX opening.

---

## 4. Safe Live Google Drive Acceptance Procedure (Disposable Account First)

**Prerequisites:** Explicit Ron approval, **non-personal disposable Google account**, dedicated OAuth Desktop client ID (`drive.file` scope only), disposable sample vault (~50–100 MB).

1. Launch non-TEST-MODE Personal Vault with `--user-data-dir=C:\Accept\GDriveProfile\`.
2. Open **Settings → Backup & Restore → Google Drive**:
   - Confirm no `TEST MODE` or `Simulated` badge is present.
   - Complete real browser OAuth consent flow; confirm **only** `drive.file` permission is requested.
3. Create a fresh backup folder (e.g. `Personal Vault Test Backup 2026`). Confirm duplicate-name warning if creating a colliding folder name.
4. Generate and save the recovery key **outside** Google Drive (e.g. `C:\Accept\gdrive-recovery-key.txt`).
5. Run **initial encrypted backup**; confirm progress bar, item counts, transferred bytes, and final completion message.
6. Run **Verify backup**; confirm **`Verified on <date>`** appears and matches actual verification.
7. Add 3 new disposable files to the vault, run **Back up now** (incremental); confirm only new objects upload and prior chunks are reused.
8. Simulate token expiry / revoke access in Google Account security settings; confirm Personal Vault displays an actionable **Reconnect Google Drive** error without crashing or logging secrets/tokens.
9. Reconnect, verify **Back up now** resumes cleanly.
10. Disconnect local original media and vault, then run **Restore from a backup** into `C:\Accept\GDriveRestored\`:
    - Verify **wrong recovery key** is rejected cleanly.
    - Verify **correct recovery key** restores all files, names, favorites, albums, and documents with 100% SHA-256 match against originals.
11. Revoke the disposable OAuth app grant and delete the disposable Google Drive test folder when finished.

---

## 5. Ron's Isolated 7,921-Photo Acceptance Trial Gate

Only after Ron explicitly authorizes starting the personal trial:

- Use a brand-new isolated `--user-data-dir`, isolated vault directory, and read-only source pointers (never overwriting `D:\organizer` or prior protected environments).
- Confirm originals stay read-only before and after import/indexing.
- Track real-world throughput, peak memory, recognition quality on real family/pet photos, and any UI friction items.
