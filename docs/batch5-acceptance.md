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

## Release decision

Require a green integrated build, completed sustained workload, packaged UI and recovery verification, and the authorized live provider, removable drive, network storage and signed installer checks. Record untested boundaries explicitly. A simulated provider does not certify a live account.
