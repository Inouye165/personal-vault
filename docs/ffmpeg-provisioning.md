# FFmpeg and FFprobe Provisioning (Windows x64)

Updated: December 20, 2026.

## Distribution & Integrity

- **Source:** `GyanD/codexffmpeg` (`https://www.gyan.dev/ffmpeg/builds/`)
- **Pinned Version:** `9.1` (`essentials_build`)
- **Archive URL:** `https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip`
- **Archive SHA-256:** `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd`
- **Binary SHA-256 (`ffmpeg.exe`, 110,590,976 bytes):** `ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07`
- **Binary SHA-256 (`ffprobe.exe`, 110,374,912 bytes):** `df0199f606faa88e9ad192732a7c3987acfb647663534c297772e17730611a08`
- **License:** `GPL-3.0-or-later` (full `LICENSE` extracted alongside binaries)

## Security & Approval Policy

- Production builds do **not** silently trust arbitrary `PATH` executables.
- `resolveLocalFfmpeg()` checks approved locations only:
  1. Explicit `PV_FFMPEG_PATH` / `PV_FFPROBE_PATH` overrides (dev/test).
  2. Packaged `<resourcesPath>/bin/`.
  3. App-managed `<userData>/tools/ffmpeg/`.
  4. Development checkout cache `build/ffmpeg-win-x64/` (non-packaged only).
- Both binaries are probed independently via `-version` (`shell: false`), and SHA-256 hashes are validated against `ffmpeg-manifest.json` when present.
- Granular capabilities (`mediaInspection`, `videoDecoding`, `videoConversion`, `videoRepair`, `keyframeExtraction`) are reported separately; `available: true` is returned only when **both** `ffmpeg` and `ffprobe` pass verification.

## Commands

```powershell
npm run fetch:ffmpeg   # Download, verify archive SHA-256, extract, write manifest
npm run verify:ffmpeg  # Re-verify installed binaries against manifest SHA-256
```

## Licensing & Redistribution Note

The Gyan.dev `essentials_build` is distributed under **GPL-3.0-or-later** (includes `libx264`). Any public distribution bundling these binaries must comply with GPL-3.0 redistribution requirements (including accompanying `LICENSE` and corresponding source availability). Binaries live in gitignored `build/ffmpeg-win-x64/` (~221 MB unpacked) and are never committed to Git.

## Update Process

To upgrade FFmpeg: update `PINNED_FFMPEG` in `scripts/fetch-ffmpeg-win-x64.mjs`, re-run `npm run fetch:ffmpeg`, update the hashes in this document and `THIRD_PARTY_NOTICES.md`, and run `npm run verify:ffmpeg` plus the video acceptance tests.
