# Personal Vault — Batch 5 Live Storage & Account Acceptance Procedures

These procedures are for **authorized manual acceptance testing** on disposable storage targets and accounts. Never run any procedure below against Ron's personal library, production catalog, production vault, or production Google Drive files.

## 0. Safety Preconditions (All Targets)

1. Stage two **completely separate** non-`TEST MODE` acceptance environments (one for Physical USB, one for Live Google Drive) using:

   ```powershell
   npm run stage:live-backup-kits -- --unpacked-dir dist/win-unpacked --usb-out-dir <usb-kit-dir> --gdrive-out-dir <gdrive-kit-dir> --sources-dir <synthetic-sources-dir>
   ```

   Each environment isolates its own `profile`, `vault`, `temp`, `logs`, `restore-targets`, and `lib` tooling (`scripts/run-live-backup-acceptance.mjs` + `scripts/verify-restored-backup-integrity.ps1`). Never share a profile or vault across USB and Google Drive tests, and never use a production profile. Both launchers enforce `--require-live-target`, refusing local fixed-disk dry runs and simulated Google Drive results from qualifying as live acceptance.

2. Use only **synthetic or authorized disposable test media** (mixed JPEG/PNG/WebP photos, playable MP4 video, PDF/DOCX/TXT documents, duplicate files, Unicode filename).
3. Record exact source SHA-256 hashes before starting (`Get-FileHash -Algorithm SHA256`). After every test, confirm all original files remain byte-for-byte identical (size, `mtime`, SHA-256).
4. Record the tested Personal Vault commit SHA, version, Windows build, and filesystem type.

---

## 1. Live Google Drive Acceptance (Disposable Account Only)

### Prior Evidence Baseline (December 26, 2026)

- Tested version: `v0.1.3` (`schemaVersion: 32`), isolated folder `Personal Vault Live Test 2026-12-26-2b17`.
- Verified: initial encrypted backup (`33/33` objects, `17.15 MB`), full verification (`34` files), incremental backup (`32` reused, `7` new), mid-flight pause/resume (`38` reused, `10` new, `46` verified files), wrong-key rejection, clean full restore (`21/21` SHA-256 match, `21/21` source invariance), disconnect/reconnect (`3/3` recovery points readable), `0` runtime errors.

### Code Changes Since December 26 Requiring Re-Verification

Because Batches 1–5B (through candidate `57c0091352c971b9218411c98475c59848e587fb`) changed backup transport, OAuth refresh coalescing, prefix listing caches, catalog schema (`32 → 35` current), async `rm` temp cleanup, `snapshot-worker` cancellation guards, `catalog-recovery` marker ownership checks, and off-main-thread restore rebind/validation (while keeping the encrypted `.pvchunk` transport envelope format unchanged so restored `schema 32` backups still migrate cleanly under `CURRENT_SCHEMA_VERSION = 35`), the following checks **must** be re-run against a disposable live Google Drive account before claiming live Drive parity on schema 35:

1. **Initial encrypted backup** with newly generated recovery key into a fresh disposable folder (verify key-file exclusion from uploads).
2. **Schema 35 recovery point verification** (`verify backup` reads back encrypted objects and reports `schemaVersion: 35`).
3. **Incremental backup** after adding 2 new files and modifying nothing else (confirm unchanged chunk reuse & lazy `listChildren` caching).
4. **Mid-upload interruption & resume** (pause or cut network mid-upload; restart app; resume; confirm previous recovery point remains readable and new snapshot completes cleanly).
5. **Token expiry / `401` forced refresh** (wait for token expiry or revoke access token; verify single-flight refresh with zero double-counted bandwidth or broken partial uploads).
6. **Simulated/observed HTTP `429` or `5xx` rate-limit backoff** (confirm plain-language rate-limit message, no `"Reconnect your backup location"` contradiction, and healthy recovery point preserved).
7. **Corrupted remote object detection** (corrupt one disposable `.pvchunk` inside the test Drive folder; confirm verify fails closed without silently overwriting good backups).
8. **Wrong recovery key rejection** in Guided Restore (fail-closed, no partial files written).
9. **Full clean restore into a fresh profile** (remove/rename disposable source & vault; restore photos, playable video, documents, ratings/favorites, albums, People & Pets identities + confirmed assignments, search; verify SHA-256 of every restored file).
10. **Clean revocation** (sign out, revoke disposable OAuth grant in Google Account security settings, delete disposable Drive test folder).

> **Note:** Automated tests in `tests/main/backup-google-drive-resilience.test.ts` and `tests/main/batch5-disaster-recovery-acceptance.test.ts` cover fault injection via the simulated Drive provider only and do **not** replace this live OAuth test.

---

## 2. USB Drive — NTFS

1. Format a disposable USB drive as **NTFS**. Record drive letter and free space.
2. Create an isolated backup destination folder (e.g. `X:\pv-test-ntfs-backup`).
3. Run:
   - Initial encrypted backup of synthetic mixed media (photos + MP4 + PDF/DOCX/TXT + Unicode filename).
   - Full `Verify backup` (confirm 100% SHA-256 match).
   - Add 3 new files, run incremental backup (confirm unchanged chunk reuse).
   - **Mid-backup safe unplug test** (during active write, disconnect USB drive): confirm plain-language disconnected warning, zero crash, zero corruption of Snapshot 1.
   - Reconnect USB drive, re-run `Verify backup` on Snapshot 1 (must PASS) and complete a new Snapshot 2.
   - Rename disposable source & original vault; run Guided Restore into a fresh profile; verify restored SHA-256 hashes, video playback, and People & Pets identities.
4. Inspect `X:\pv-test-ntfs-backup` for leftover `job-*` temp folders after completion or cancelled retry. Confirm zero unrelated sibling files were modified or deleted.

---

## 3. USB Drive — exFAT

1. Format a disposable USB drive as **exFAT** (note: Windows exFAT may report `ino === 0n` for file identities; Batch 1 intentionally fails closed instead of unlinking unproven files).
2. Repeat the **NTFS** checklist above (`initial → verify → incremental → unplug mid-backup → reconnect → verify Snapshot 1 → restore into fresh profile`).
3. Specifically check:
   - Exclusive no-overwrite object publication succeeds cleanly.
   - Unicode filenames (accented / CJK / spaces) round-trip intact through catalog metadata and restore.
   - Cancelled backup / interrupted recovery does **not** fail destructively or delete foreign files in the destination root.
   - Document any lingering `.tmp` / partial files left safely by fail-closed `ino === 0n` behavior.

---

## 4. USB Drive — FAT32 Limitations

1. Format a disposable USB drive (≤ 32 GB) as **FAT32**.
2. Verify **normal small-object backups** (chunked `.pvchunk` objects stay well below FAT32's 4 GiB max file size):
   - Initial backup + verify + incremental + full restore into fresh profile with synthetic media.
3. Verify **FAT32 boundary handling**:
   - Single large video > 4 GiB (e.g. chunked into backup storage): confirm backup chunks never exceed 4 GiB and restore reassembles the exact SHA-256 if target restore filesystem supports > 4 GiB (NTFS/exFAT).
   - Restore targeting FAT32 for a > 4 GiB single file: confirm graceful, plain-language space/filesystem error without partial corruption or app crash.
   - Timestamp precision (FAT32 has 2-second mtime granularity): confirm immutable original timestamps recorded in the catalog are preserved accurately after restore.
   - `ino === 0n` fail-closed cleanup safety (never deletes unrelated files).

---

## 5. NAS / SMB Network Share

1. Provision a disposable writable SMB share (e.g. `\\TEST-NAS\pv-acceptance\backup`). Verify latency and free space.
2. Run:
   - Initial encrypted backup + full verify + incremental backup.
   - **Transient share drop / permission flip**: temporarily block network access or revoke write permission mid-backup. Confirm transient `EACCES`/network error is **not** treated as corruption and never replaces healthy existing `.pvchunk` objects.
   - Restore connectivity/permissions; verify Snapshot 1 passes 100%, then complete Snapshot 2.
   - **Concurrent read/verify** and **Cancel restore** mid-transfer: confirm prompt cancellation, zero orphaned temp files in unrelated folders, and clean subsequent restore.
   - Confirm full restore into fresh local NTFS profile with independent SHA-256 checks across all restored files, playable video, documents, and confirmed People & Pets assignments.
3. Verify SMB case-insensitivity and path-length handling (long nested paths near 240+ characters).
4. Record throughput (MiB/s), peak memory, and any retry warnings.

---

## 6. Readiness Decision Gates (Batch 5B)

Keep hardware/account qualification scoped to each decision instead of blocking unrelated personal use:

| Scope                                             | Automated / Simulated Coverage                                                                     | Remaining External Requirement                                              | Blocking Status                    |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------- |
| **Isolated testing & demo**                       | Full unit/integration + 30/30 unpacked Electron verifiers + 130m stress                            | None                                                                        | Ready after Batch 5B green         |
| **Personal-library copies (read-only originals)** | Read-only source invariance + verified SHA-256 vault copy + local backup/restore                   | Optional smoke copy on Ron's chosen folder                                  | Ready after Ron's approval         |
| **Ron's personal production installation**        | Installer acceptance CI + schema forward compatibility + production `search-test-barrier` stripped | Live NTFS/USB backup test + unsigned SmartScreen acknowledgment             | Conditional on Ron's approval      |
| **Optional: Live Google Drive (`schema 35`)**     | Dec 26 `v0.1.3` (`schema 32`) live PASS + simulated Drive fault injection                          | Re-run Section 1 checklist on disposable Google account                     | Optional destination only          |
| **Optional: USB exFAT / FAT32 / NAS SMB**         | Fail-closed `ino === 0n` & `<4 GiB` chunk boundary unit tests                                      | Physical hardware/share checks (Sections 2–5)                               | **NOT claimed ready** until tested |
| **Public distribution**                           | RC bundle integrity + zero-env OAuth check + production strip                                      | OV/EV Authenticode or Azure Trusted Signing + signed `ffmpeg-manifest.json` | **NOT ready** (unsigned)           |
