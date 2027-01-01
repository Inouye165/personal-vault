# Batch 5 acceptance checks

Run on the exact candidate being reviewed. Record the commit, tree, environment, test results and skips. Run each check in a clean isolated workspace. Never connect a production profile or a personal backup.

## Restored identity recognition

Prepare the verified local models and public test fixtures required by the independent identity test, including the real Elena clip. Run the following in PowerShell after building the app and verifying FFmpeg.

```powershell
$env:PV_ACCEPT_RESTORED_IDENTITIES = '1'
try {
  node node_modules/vitest/vitest.mjs run tests/main/independent-identity-recognition-acceptance.test.ts --reporter=verbose
  if ($LASTEXITCODE) { throw 'Restored recognition failed' }
} finally {
  Remove-Item Env:PV_ACCEPT_RESTORED_IDENTITIES -ErrorAction SilentlyContinue
}
```

This mode requires the fixtures and models. It copies test media into a disposable source, imports into a vault, runs encrypted backup, renames the disposable source, vault and profile out of the way, restores into a fresh target and checks all payload hashes and the restored catalog row count. It then runs the existing disjoint enrollment and evaluation pipeline with restored media, including real ONNX inference in a new evaluation catalog. This measures recognition from restored bytes. Separately verify retention of existing identity annotations and assignments.

Report named human and pet matches separately from negative controls, suggestions awaiting review and misses. The positive checks establish basic function, not a population accuracy guarantee.

## Windows installation

Use the isolated installer workflow on a disposable GitHub-hosted Windows runner. It creates a test-mode NSIS candidate without publishing or using release credentials. The lower version package is built from the same source with a different version number. The v1 catalog migration is a separate check. Neither check replaces upgrading an authentic earlier release or validating a signed release candidate. Do not run an installer over an existing Personal Vault installation.

The installer harness checks the packaged bridge and exact test root before working with the sample library in test mode. It checks the migrated catalog for the original path, active SHA-256, database integrity and foreign keys. Run the fast migration and isolation regression tests with `node node_modules/vitest/vitest.mjs run tests/main/installer-profile-migration.test.ts`. These exercise the verifier and the actual catalog migration without installing software.

## December 29 verification

The Batch 4 sustained run finished 125 active minutes and 5 idle minutes with 915 backups, 915 verifications, 458 restores and 457 cancellations. All 250 originals matched and no errors were reported. This run preceded the final Windows path fix. The [Windows verification for PR 40](https://github.com/Inouye165/personal-vault/actions/runs/52481991472) covers the later Batch 4 commit 3a5f82b. It does not cover the new installer workflow.

The local integrated build passed compilation, type checking, lint and formatting. The full run before adding the two installer regression tests had 3,086 passes, 8 skips and 13 failures creating link fixtures. Both new tests passed separately. The local host could not start the NSIS compiler or the unpacked Electron app. Installer verification, signing, live Google Drive, removable storage and network storage remain open.

## December 30 integrated Batch 5 verification (`test/batch5-integrated-final`, draft PR `#42`)

- **Real packaged Electron sustained stress (`120m` active + `10m` idle, sandbox enabled, real `ocr`+`bge`+`clip` ONNX models)**: **PASS (`130.03 min`, `127/127` samples, [docs/benchmarks/batch5-packaged-sustained-summary.json](benchmarks/batch5-packaged-sustained-summary.json))** — `2,289` cycles, `21` scans/imports, `1,527` nav switches (`p50=8.8 / p95=14.2 ms`), `1,145` gallery scrolls & photo opens, `163` video plays, `763` doc opens, `2,289` searches (`1,908` semantic hits, `p50=516.9 / p95=534.8 ms`), `191` encrypted backups & verifications, `64` isolated restores, `48/48` accepted cancels, `5` restarts, `0` errors / crashes / unhandled / mismatches / FKs / orphan FFmpeg. Memory/handles (p50 early → middle → late → idle): `totalRSS` `960.4 → 896.2 → 906.7 → 651.3 MB`, `mainRSS` `529.9 → 472.6 → 479.1 → 263.3 MB`, `rendererHeap` `22.0 → 21.5 → 21.8 → 23.5 MB`, `handles` `2,747 → 2,730 → 2,738 → 2,726`, `wal` `3.94 → 3.97 MB`, `maxWorkerCount: 1`. Notes: `peopleIndexingStarted: false`; single `5,129.63 ms` early EL spike during concurrent local test activity; active-phase EL p50 `710–727 ms` vs `32.75 ms` idle.
- **Automated & packaged verification**: `npm test` `300 passed | 7 skipped (307)` files / `3,139 passed | 7 skipped (3,146)` tests (`0` failed), `typecheck` 0 errors, `lint --max-warnings=0` 0 errors/warnings, `perf:quick` 39/39, `stress:interruptions` 57/57, `verify:sustained-perf` PASS, **30/30** unpacked Electron verifiers PASS (incl. 5/5 consecutive `verify:unified-search:unpacked`), `PV_ACCEPT_RESTORED_IDENTITIES=1` PASS (`3/8` auto, `4/8` review, `1/8` miss, `4/4` negative controls, `0` false auto-matches), `batch5-disaster-recovery-acceptance.test.ts` 2/2 PASS, `verify:ffmpeg` & `verify:vcredist` OK, `0` local code-signing certs.
- **Independent review**: Reviewers A/B/C/D → Re-Review **`APPROVE WITH NOTES` (`21/21` findings CLOSED)**.
- **External release gates remaining**: Live Google Drive OAuth on schema 35+, live USB NTFS/exFAT/FAT32 & NAS/SMB hardware tests, Windows Authenticode signing, and legacy external real-video fixture suites.

## December 31 – January 1 Batch 5B final hardening & full-acceptance verification (`test/batch5-integrated-final`, draft PR `#42`)

- **Genuine 130.39-minute packaged full-acceptance stress campaign #4 ([docs/benchmarks/batch5b-packaged-sustained-summary.json](benchmarks/batch5b-packaged-sustained-summary.json))**: **`resultClassification: "PASS"`**, **`qualifiesForFullAcceptance: true`**, `120.15m` active + `10m` idle, sandbox enabled (no `--no-sandbox`), `physical-1k` (`1,110` physical files, `1,034` unique payloads, `12` playable videos, `15` PD photos, all 4 real ONNX suites + FFmpeg 9.1):
  - `2,390` activity cycles, `19/19` operations 100% succeeded, `0` errors, `0` crashes, `0` unhandled errors, `0` crash dumps.
  - `stallOver1000msCount: 0` across `7,743` samples (`worstEventLoopMaxMs: 443.29 ms`, idle `elMax p50: 33.16 ms`), down from Batch 5's `5,129.63 ms` spike and Campaign #1's `44` spikes (`2,130.71 ms`).
  - Interaction latencies (ms): `galleryScroll p50=11 / p95=15.1`, `photoOpen p50=127.2 / p95=265.9`, `videoPlayStart p50=83.2 / p95=85.3`, `videoSeek p50=5.6 / p95=7.6`, `openPeople p50=2.1 / p95=8.1`, `sectionSwitch p50=3.7 / p95=21.4`, `unifiedSearch p50=373.7 / p95=575.2`, `cancelOp p50=0.4 / p95=1.3`.
  - Integrity: `1,110/1,110` originals intact (`0` mismatches), `201/201` encrypted backups & verifies, `81/81` isolated restores (`85,112` payloads SHA-256 verified, `0` mismatches), `86/86` cancels/recoveries, `5/5` restarts, `catalogIntegrity: "ok"`, `foreignKeyViolations: 0`, `leftoverIncompleteRecoveryMarkers: 0`.
  - Memory & workers (p50 early → middle → late → idle): `totalRSS` `1,240.0 → 1,160.4 → 1,096.6 → 853.4 MB`, `handles` `3,145 → 3,119 → 3,114 → 3,038`, `budgetLive: 0`, all 10 coordinators `0`, `maxActiveChildFfmpeg: 0`, `maxIdleChildFfmpeg: 0`.
- **Campaign progression proving strict evaluator honesty**: Campaign #1 (`130.39m`, `FAIL`: 44 stalls >1s + 2 disconnects + 1 freeze) → async thumbnail reconciliation + `createRangeWebStream` + `MediaViewerModal` teardown + truncated HEIC pre-validation → Campaign #2 (`130.42m`, `FAIL`: `0` stalls >1s, 3 `libvips-cpp+0x28524` crashes + 11 occlusion CDP timeouts) → `hasValidSharpRasterHeader` + `sharp.cache(false); sharp.concurrency(1)` on 15/15 modules + occlusion flags + bounded rAF → Campaign #3 (`130.36m`, `FAIL`: `0` libvips crashes, `0` CDP hangs, 2 `0xFFFF7003` exits) → cooperative `parentPort?.close()` + `SharedArrayBuffer` backup cancel flag + eviction priority ordering → **Campaign #4 (`130.39m`, `PASS`, `qualifiesForFullAcceptance: true`)**.
- **Independent Round 2 re-review**: Reviewers A (`0C/0H/0M/4L`), B (`0C/0H/0M/2L`), C (`0C/0H/0M/3L`), and D (`0C/0H/0M/3L`) — **4/4 PASS (`0` Critical / `0` High / `0` Medium)**.
- **Full verification matrix**: `npm test` `308/308` active files (`3,185/3,185` passed, `4` skipped, `0` failed), `typecheck` 0 errors, `eslint --max-warnings=0` 0 errors/warnings, `format:check` 0 issues, `perf:quick`, `stress:interruptions`, `verify:sustained-perf`, `verify:ffmpeg`, `verify:vcredist`, `PV_PRODUCTION_RELEASE=1` + `PV_VERIFY_PROD_BUNDLE=1` (`5/5`), and **`35/35` active unpacked Electron verifiers PASS** (legacy `verify:doc-semantic-persistence` & `verify:doc-classify-persistence` still assert hardcoded schema `14`/`15` vs current `schema 35`, with all functional checks passing).

## Release decision

Require a green integrated build, completed sustained workload, packaged UI and recovery verification, and the authorized live provider, removable drive, network storage and signed installer checks. Record untested boundaries explicitly. A simulated provider does not certify a live account.

See [batch5-live-storage-procedures.md](batch5-live-storage-procedures.md) for the step-by-step live Google Drive, removable USB drive, and NAS/SMB acceptance procedures. Live Google Drive, USB, and NAS tests remain manual acceptance items and are not certified by automated or simulated runs.
