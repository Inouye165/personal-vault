# Windows app updates

Personal Vault checks its configured update feed at startup. **Check for updates** is also available next to the version in the sidebar. If a newer build is available, **Update now** downloads it and restarts Personal Vault after active vault writes and backups finish. **Later** leaves the running version in use. A failed check or download can be retried.

## Manual GitHub Releases (`workflow_dispatch`)

[`.github/workflows/release-windows.yml`](../.github/workflows/release-windows.yml) runs manually via `workflow_dispatch` on `windows-latest` (so stacked PR merges into `main` never auto-publish unsigned releases):

1. Installs dependencies (`npm ci`), verifies the pinned Microsoft-signed `vc_redist.x64.exe` (`npm run fetch:vcredist`), and runs `npm run build`, `npm run typecheck`, zero-warning `npm run lint -- --max-warnings=0`, and `npm test` (where tests needing optional gitignored local CLIP/OCR weights automatically report skipped when those weights are not present locally, while all offline deterministic tests run on clean CI). To run optional local-model suites locally as well, provision the pinned model caches into `spikes/` before running `npm test`.
2. Computes the next strictly increasing SemVer tag (`v0.1.1`, `v0.1.2`, ...) via `scripts/compute-release-version.mjs` from existing tags/releases and `package.json`. Manual `workflow_dispatch` also accepts an optional explicit `version` override.
3. Builds an RC bundle configured for public GitHub Releases (`--feed-provider=github`, `private: false` by default so installed apps do not need a `GH_TOKEN`) via `scripts/build-release.mjs` and fails closed if `app-update.yml` contains any embedded credentials.
4. Verifies `latest.yml`, `.exe`, `.exe.blockmap`, `SHA256SUMS.txt`, and `build-manifest.json` via `npm run verify:release-bundle`.
5. Uploads the installer, blockmap, checksums, manifest, and `latest.yml` (last) to a **draft** GitHub Release before flipping `--draft=false --latest` atomically.

## Move an existing installation onto the update feed

Install the first feed-enabled Windows release manually (for example `Personal-Vault-Setup-0.1.1.exe` from the first automated GitHub Release). Original `0.1.0` builds use `updates.invalid` so local/unpacked builds never contact a live feed. Close Personal Vault before running that one-time bootstrap installer and keep the same installation location; your existing catalog and vault remain intact. Once installed, subsequent published releases become available inside the app automatically via startup check or **Check for updates**.

## Manual release builds (GitHub or private HTTPS feed)

For a public GitHub Releases build (the CI default), or to opt into a private GitHub feed (`--github-private=true`) or a private HTTPS feed (`--feed-provider=generic`), run:

```powershell
# Public GitHub Releases feed
npm run build:release -- --mode=rc --version=0.1.1 --feed-provider=github --output-dir=dist/rc
npm run verify:release-bundle -- --bundle-dir=dist/rc --expected-tag=v0.1.1

# Private HTTPS feed
npm run build:release -- --mode=rc --version=0.1.1 --feed-provider=generic --feed-url=https://your-private-host/personal-vault/win-x64 --output-dir=dist/rc
npm run verify:release-bundle -- --bundle-dir=dist/rc --expected-tag=v0.1.1
```

Verify the installer using the SHA-256 in `SHA256SUMS.txt`. For a generic HTTPS feed, publish the installer and blockmap first and publish `latest.yml` last so clients never fetch a manifest before its assets exist.

A build with `--feed-provider=none` (including default local `npm run build:installer`) uses the `updates.invalid` sentinel and makes no update requests. Preview/test builds use separate app identities. Run `npm run verify:updater` for the isolated three-step Windows installer test (`0.1.0` -> manual `0.1.1` -> in-app `0.1.2`) before modifying updater behavior.

## Operational safeguards

- **Shortcut and taskbar pinning**: Pin only the installed executable (for example `%LocalAppData%\Programs\Personal Vault\Personal Vault.exe`) or the Start Menu / Desktop shortcut managed by the NSIS installer. Do not pin temporary `dist\win-unpacked` or staging binaries—once the catalog schema advances, launching an older pinned executable will fail schema compatibility checks against the live catalog.
- **Unpacked and staging run isolation**: Always pass `--user-data-dir=<isolated-dir>` when launching unpacked, staging, or PR verification builds on a machine with an active catalog so they cannot touch or upgrade the live user catalog.
- **Same-machine NSIS installers (`mode=test-updater` vs `mode=rc`)**: `mode=test-updater` uses the separate `com.personalvault.updatertest` test identity intended for automated `verify:updater` runs, whereas `mode=rc` uses `com.personalvault.app`. Do not mix interactive installs on the same machine without verifying the target install directory, and verify `/D=` paths point to an isolated directory before running silent NSIS checks.
- **Windows SChannel feed checks and artifact pruning**: Verify private HTTPS feed reachability with a Windows SChannel client (for example `Invoke-WebRequest`) rather than relying solely on `curl`, so TLS trust issues that affect `electron-updater` are caught before release. Publish the installer, blockmap, and `SHA256SUMS.txt` before `latest.yml`, and archive or clean up stale local `dist\win-unpacked` staging builds once a release is promoted.

## Publisher-side Google Drive OAuth configuration

Personal Vault releases can embed the publisher's **Google OAuth 2.0 Desktop client** identifiers at build time so ordinary users can click **Connect Google Drive** without PowerShell, environment variables, or a Google Cloud project:

- Configure repository secrets `PV_GOOGLE_CLIENT_ID` and `PV_GOOGLE_CLIENT_SECRET` in GitHub (**Settings → Secrets and variables → Actions**). [`.github/workflows/release-windows.yml`](../.github/workflows/release-windows.yml) passes them into `electron-vite build` (`__PV_BUILD_GOOGLE_CLIENT_ID__` / `__PV_BUILD_GOOGLE_CLIENT_SECRET__`).
- Runtime overrides still work in order: explicit constructor option → runtime `PV_GOOGLE_CLIENT_*` env var → build-time default.
- **TEST MODE builds** (`PV_BUILD_TEST_MODE=1`) always leave build-time OAuth defaults empty so test builds never carry or touch real Google credentials.
- Desktop OAuth client identifiers are non-confidential installed-app identifiers; actual user security comes from **PKCE S256**, local loopback redirect (`127.0.0.1`), minimal **`drive.file`** scope, per-user browser consent, OS `safeStorage` token encryption, and client-side `aes-256-gcm-v1` encryption. Never commit client credentials, tokens, or recovery keys into Git or logs.
- In Google Cloud Console (**OAuth consent screen / Google Auth Platform**), confirm the **Google Drive API** is enabled and switch publishing status from **Testing** to **In production** (removes the 100-test-user limit and 7-day token expiry; `drive.file` qualifies for Google's free verification without a paid CASA audit).
- **Fail-closed release gate (`scripts/verify-release-oauth.mjs`):** Production releases pass `--require-google-oauth` to `scripts/build-release.mjs`, which verifies OAuth env vars before building, launches the actual packaged `Personal Vault.exe` with **zero** runtime OAuth env vars to confirm `isConfigured: true` & `isFeatureEnabled: true`, and rejects any release metadata or `startup.log` containing credential strings. Use `workflow_dispatch` input `draft_only: true` to build and verify a draft release installer before publishing as `Latest`.
- **Production test-hook stripping (`PV_PRODUCTION_RELEASE=1`):** Both `scripts/build-release.mjs --mode=rc` and `.github/workflows/release-windows.yml` set `PV_PRODUCTION_RELEASE=1`, causing `electron.vite.config.ts` to alias `search-test-barrier` to the pure no-op `src/main/services/search-test-barrier.prod.ts` stub. Isolated dev/test builds retain the strictly guarded test barrier (requiring both `PV_TEST_MODE=1` and `PV_TEST_ROOT` canonical containment).

> **Historical note (`v0.1.3` provenance):** Published `v0.1.3` (`Personal-Vault-Setup-0.1.3.exe`) was accidentally auto-published by run `51974580264` from PR `#34` commit `35eed21` (before PR `#35` merged and before GitHub OAuth secrets were saved). It was superseded by `v0.1.4` built cleanly from `main` after PR `#35`.

## Windows code-signing options

Currently, local and CI release builds skip Authenticode signing (`NotSigned`). Choose one of the following before publishing a public release:

1. **Azure Trusted Signing** (cloud HSM, low annual cost, good SmartScreen reputation ramp): sign via Microsoft Trusted Signing action/SignTool in release CI without storing raw `.pfx` files on disk.
2. **OV or EV Code Signing Certificate**: provide `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` (or cloud HSM equivalent) as GitHub release secrets and sign with RFC 3161 timestamping (`http://timestamp.digicert.com` or provider equivalent).
3. **Personal-use unsigned release** (zero purchase cost): Ron keeps the release unsigned for personal Windows use and clicks through the Windows SmartScreen prompt (`More info → Run anyway`) if shown, deferring public code signing until broader distribution.

> **CRITICAL — FFmpeg integrity after signing:** Authenticode-signing modifies `ffmpeg.exe` and `ffprobe.exe` bytes and changes their SHA-256 digests. Because `src/main/services/video/ffmpeg-manager.ts` verifies `ffmpeg-manifest.json` fail-closed, regenerate `ffmpeg-manifest.json` with the **signed** SHA-256 digests (and re-verify in the packaged app) before building/shipping the final signed installer. Do **not** weaken integrity checks or updater security.

## Rollback and forward schema compatibility

- **Manual release promotion**: `.github/workflows/release-windows.yml` is triggered manually via `workflow_dispatch` (not on every push to `main`) so stacked PR merges never auto-publish unsigned `--latest` releases.
- **Safe downgrade rejection (guardrail — NOT recovery)**:
  - `electron-updater` runs with `allowDowngrade: false`, so installed clients will never automatically downgrade to an older release.
  - `checkSchemaCompatibility` refuses to open a newer catalog (e.g., schema `v32`) with an older binary (e.g., `v0.1.2` / schema `v24`), raising `UnsupportedSchemaVersionError` so the database is never silently corrupted. This guardrail only protects your data — it does **not** restore an older working app state.
- **Actual recovery / rollback options**:
  1. **Preferred — Yank & roll forward**: Mark the affected GitHub Release as draft or non-latest immediately so clients stop receiving it, then publish a fixed higher SemVer patch release (e.g., `v0.1.4`).
  2. **True downgrade to an older binary**: Do **not** point the older binary at the migrated `v32` profile. Instead, install the older release and restore a **pre-migration encrypted backup** (taken while on `v0.1.2` / schema `v24`, or matching the target binary's schema) into a clean profile folder. Keep the migrated profile untouched until you confirm the restored library is complete.
