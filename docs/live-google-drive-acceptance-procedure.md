# Controlled Live Google Drive Acceptance Procedure (Phase C4)

Updated: December 20, 2026.

> **Safety notice**: Automated testing in this repository uses the strictly local, zero-network `SimulatedGoogleDriveService` inside `TEST MODE`. Live Google Drive OAuth, cloud uploads, and cloud restores have **not** been executed against a real Google account in this assignment.

## Prerequisites (require explicit user authorization)

1. Dedicated disposable test Google account (do **not** use a production personal account for first validation).
2. Explicitly provisioned OAuth desktop client credentials kept outside Git.
3. Synthetic test library only (no personal photos, filenames, or documents).

## Acceptance steps

1. Sign in via PKCE loopback OAuth and confirm tokens stay in OS secure storage (never logged or written to plaintext files).
2. Create an isolated Drive folder and run an initial **encrypted** backup (`aes-256-gcm-v1`) with a freshly generated recovery key.
3. Verify backup integrity (`full_readback`) and confirm all remote chunk SHA-256 hashes match the manifest.
4. Add 2 synthetic files, run an incremental backup, and confirm previously uploaded chunks are reused.
5. Revoke/expire access token, confirm plain-language reconnect prompt, reconnect, and resume cleanly without losing prior recovery points.
6. Attempt Guided Restore with an **incorrect** recovery key → confirm clean rejection.
7. Complete Guided Restore into a fresh isolated profile with the **correct** recovery key → confirm 100% SHA-256 match on all restored files.
8. Confirm zero original files were altered and remove the temporary Drive test folder only after verification completes.
