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

Install the first feed-enabled Windows release manually (for example `Personal-Vault-Setup-0.1.1.exe` from the first automated GitHub Release). Original `0.1.0` builds use `updates.invalid` so local/unpacked builds never contact a live feed. Close Personal Vault before running that one-time bootstrap installer and keep the same installation location; your existing catalog and vault remain intact. Once installed, subsequent merges to `main` become available inside the app automatically via startup check or **Check for updates**.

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

## Rollback and forward schema compatibility

- **Manual release promotion**: `.github/workflows/release-windows.yml` is triggered manually via `workflow_dispatch` (not on every push to `main`) so stacked PR merges never auto-publish unsigned `--latest` releases.
- **Yanking a bad release**: Mark the affected GitHub Release as draft or non-latest immediately so clients stop receiving it. Because `electron-updater` runs with `allowDowngrade: false`, installed clients move forward via a new higher SemVer patch release (`vX.Y.(Z+1)`), not automatic downgrade.
- **Catalog schema compatibility (currently v32)**: `checkSchemaCompatibility` refuses to open a newer catalog with an older application binary (`UnsupportedSchemaVersionError`). Before manually rolling back to an older installer version, restore a pre-migration encrypted backup into a clean profile folder rather than opening the upgraded catalog with the older binary.
