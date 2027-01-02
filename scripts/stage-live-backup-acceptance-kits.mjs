#!/usr/bin/env node
/**
 * Stages two completely separated non-TEST-MODE live acceptance environments:
 *   1. Physical USB acceptance kit (`--usb-out-dir`)
 *   2. Live Google Drive acceptance kit (`--gdrive-out-dir`)
 *
 * Zero machine-specific paths, zero embedded credentials, zero personal files.
 * Both kits keep `app-update.yml` removed, isolate `userData`/`vault`/`temp`/
 * `logs`/`restore-targets`, and enforce `--require-live-target`.
 *
 * Usage:
 *   node scripts/stage-live-backup-acceptance-kits.mjs \
 *     --unpacked-dir dist/win-unpacked \
 *     --usb-out-dir <path> \
 *     --gdrive-out-dir <path> \
 *     --sources-dir <path-to-synthetic-sources> \
 *     [--source-manifest <path-to-SOURCE-SHA256-MANIFEST.json>]
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNotProductionPath } from './lib/live-backup-acceptance-checks.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

function getArg(name, fallback = null) {
  const idx = process.argv.indexOf(name)
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1]
  const prefix = `${name}=`
  const match = process.argv.find((a) => a.startsWith(prefix))
  return match ? match.slice(prefix.length) : fallback
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase()
}

function gitHead() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : 'unknown'
}

function buildUsbLauncherPs1() {
  return `[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$UsbTargetFolder,
  [switch]$ResetClean
)

$ErrorActionPreference = 'Stop'
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$resolvedTarget = [System.IO.Path]::GetFullPath($UsbTargetFolder)
$targetRoot = [System.IO.Path]::GetPathRoot($resolvedTarget)

if ([string]::Equals($resolvedTarget.TrimEnd('\\'), $targetRoot.TrimEnd('\\'), [System.StringComparison]::OrdinalIgnoreCase)) {
  Write-Error "Refusing drive root as backup destination: $resolvedTarget"
  exit 2
}
if (Test-Path -LiteralPath $resolvedTarget) {
  if (@(Get-ChildItem -LiteralPath $resolvedTarget -Force -ErrorAction Stop).Count -gt 0) {
    Write-Error "Refusing non-empty folder: $resolvedTarget"
    exit 2
  }
}

Remove-Item Env:PV_TEST_MODE -ErrorAction SilentlyContinue
Remove-Item Env:PV_TEST_ROOT -ErrorAction SilentlyContinue
Remove-Item Env:PV_GOOGLE_CLIENT_ID -ErrorAction SilentlyContinue
Remove-Item Env:PV_GOOGLE_CLIENT_SECRET -ErrorAction SilentlyContinue
Remove-Item Env:PV_UPDATE_FEED_URL -ErrorAction SilentlyContinue
Remove-Item Env:PV_UPDATE_FEED_TOKEN -ErrorAction SilentlyContinue
Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
$env:PV_ENABLE_GOOGLE_DRIVE_BACKUP = '0'
$env:PV_DISABLE_AUTO_UPDATE = '1'
$env:PV_RESTORED_LIBRARIES_ROOT = (Join-Path $scriptDir 'restore-targets')
$env:TEMP = (Join-Path $scriptDir 'temp')
$env:TMP = (Join-Path $scriptDir 'temp')

$logsDir = Join-Path $scriptDir 'logs'
New-Item -ItemType Directory -Force -Path $logsDir, $env:TEMP, $env:PV_RESTORED_LIBRARIES_ROOT | Out-Null
$reportPath = Join-Path $logsDir 'usb-acceptance-report.json'
$runner = Join-Path $scriptDir 'lib\\run-live-backup-acceptance.mjs'

$nodeArgs = @($runner, '--kit-root', $scriptDir, '--destination-kind', 'local_fs', '--target-path', $resolvedTarget, '--report-path', $reportPath, '--require-live-target')
if ($ResetClean) { $nodeArgs += '--reset-clean' }

& node @nodeArgs
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0) {
  Write-Error "USB live acceptance FAILED (exit code: $exitCode). See $reportPath"
  exit $exitCode
}
$report = Get-Content -LiteralPath $reportPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($report.ok -ne $true -or $report.qualifiesForLiveAcceptance -ne $true) {
  Write-Error "USB live acceptance report did not qualify as live PASS. See $reportPath"
  exit 1
}
Write-Host "PASS: Physical USB 20-step live acceptance completed. Report: $reportPath" -ForegroundColor Green
exit 0
`
}

function buildGdriveLauncherPs1() {
  return `[CmdletBinding()]
param(
  [string]$DriveFolderName = '',
  [switch]$ResetClean
)

$ErrorActionPreference = 'Stop'
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$logsDir = Join-Path $scriptDir 'logs'
$tempDir = Join-Path $scriptDir 'temp'
$restoreDir = Join-Path $scriptDir 'restore-targets'
New-Item -ItemType Directory -Force -Path $logsDir, $tempDir, $restoreDir | Out-Null

if ([string]::IsNullOrWhiteSpace($DriveFolderName)) {
  $ts = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
  $DriveFolderName = "PV-Live-GDrive-Acceptance-$ts"
}

Write-Host '============================================================================' -ForegroundColor Cyan
Write-Host '  PERSONAL VAULT - AUTOMATED 20-STEP LIVE GOOGLE DRIVE ACCEPTANCE' -ForegroundColor Cyan
Write-Host "  Isolated Root:  $scriptDir" -ForegroundColor Cyan
Write-Host "  Cloud Folder:   $DriveFolderName (9 synthetic files, ~33 KB)" -ForegroundColor Cyan
Write-Host '============================================================================' -ForegroundColor Cyan
Write-Host 'Credentials stay in process memory only and are NEVER logged or saved.' -ForegroundColor Yellow
Write-Host 'Cloud test data is NOT deleted automatically without your approval.' -ForegroundColor Yellow
Write-Host ''

Remove-Item Env:PV_TEST_MODE -ErrorAction SilentlyContinue
Remove-Item Env:PV_TEST_ROOT -ErrorAction SilentlyContinue
Remove-Item Env:PV_UPDATE_FEED_URL -ErrorAction SilentlyContinue
Remove-Item Env:PV_UPDATE_FEED_TOKEN -ErrorAction SilentlyContinue
Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
$env:PV_DISABLE_AUTO_UPDATE = '1'
$env:PV_RESTORED_LIBRARIES_ROOT = $restoreDir
$env:TEMP = $tempDir
$env:TMP = $tempDir

$reportPath = Join-Path $logsDir 'gdrive-acceptance-report.json'
$runner = Join-Path $scriptDir 'lib\\run-live-backup-acceptance.mjs'
$exitCode = 1
try {
  if ([string]::IsNullOrWhiteSpace($env:PV_GOOGLE_CLIENT_ID)) {
    $cid = Read-Host 'Enter Google OAuth 2.0 Desktop Client ID'
    if ([string]::IsNullOrWhiteSpace($cid)) { Write-Host 'Cancelled.' -ForegroundColor Red; exit 1 }
    $env:PV_GOOGLE_CLIENT_ID = $cid.Trim()
  }
  if ([string]::IsNullOrWhiteSpace($env:PV_GOOGLE_CLIENT_SECRET)) {
    $sec = Read-Host 'Enter Google OAuth Client Secret (masked, Enter if none)' -AsSecureString
    $plain = [System.Net.NetworkCredential]::new('', $sec).Password
    if (-not [string]::IsNullOrWhiteSpace($plain)) {
      $env:PV_GOOGLE_CLIENT_SECRET = $plain.Trim()
    }
    $plain = $null
  }
  $nodeArgs = @($runner, '--kit-root', $scriptDir, '--destination-kind', 'google_drive', '--drive-folder-name', $DriveFolderName, '--report-path', $reportPath, '--require-live-target')
  if ($ResetClean) { $nodeArgs += '--reset-clean' }
  Write-Host "\`nStarting 20-step live Google Drive acceptance (browser consent: drive.file)..." -ForegroundColor Cyan
  & node @nodeArgs
  $exitCode = $LASTEXITCODE
} finally {
  Remove-Item Env:PV_GOOGLE_CLIENT_ID -ErrorAction SilentlyContinue
  Remove-Item Env:PV_GOOGLE_CLIENT_SECRET -ErrorAction SilentlyContinue
}

if ($exitCode -ne 0) {
  Write-Error "Live Google Drive acceptance FAILED (exit code: $exitCode). See $reportPath"
  exit $exitCode
}
$report = Get-Content -LiteralPath $reportPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($report.ok -ne $true -or $report.qualifiesForLiveAcceptance -ne $true) {
  Write-Error "Live Google Drive acceptance report did not qualify as live PASS. See $reportPath"
  exit 1
}
Write-Host "\`nPASS: Live Google Drive 20-step acceptance completed. Report: $reportPath" -ForegroundColor Green
Write-Host "Reminder: Disposable folder '$DriveFolderName' was preserved until you approve cleanup." -ForegroundColor Yellow
exit 0
`
}

function stageOne({ outDir, purpose, unpackedDir, sourcesDir, sourceManifestPath, appSha }) {
  const safeOut = assertNotProductionPath(outDir, `${purpose} kit output dir`)
  for (const sub of [
    'profile',
    'vault',
    'temp',
    'logs',
    'restore-targets',
    'lib',
    'synthetic-sources'
  ]) {
    mkdirSync(join(safeOut, sub), { recursive: true })
  }

  const appOut = join(safeOut, 'app')
  cpSync(unpackedDir, appOut, { recursive: true })
  for (const forbidden of ['app-update.yml', 'test-mode.json']) {
    const p = join(appOut, 'resources', forbidden)
    if (existsSync(p)) rmSync(p, { force: true })
  }

  cpSync(sourcesDir, join(safeOut, 'synthetic-sources'), { recursive: true })
  cpSync(sourceManifestPath, join(safeOut, 'SOURCE-SHA256-MANIFEST.json'))

  const libOut = join(safeOut, 'lib')
  const runnerSrc = readFileSync(
    join(repoRoot, 'scripts', 'run-live-backup-acceptance.mjs'),
    'utf8'
  ).replace(
    "from './lib/live-backup-acceptance-checks.mjs'",
    "from './live-backup-acceptance-checks.mjs'"
  )
  writeFileSync(join(libOut, 'run-live-backup-acceptance.mjs'), runnerSrc, 'utf8')
  writeFileSync(
    join(libOut, 'live-backup-acceptance-checks.mjs'),
    readFileSync(join(repoRoot, 'scripts', 'lib', 'live-backup-acceptance-checks.mjs'), 'utf8'),
    'utf8'
  )
  const verifierCliSrc = readFileSync(
    join(repoRoot, 'scripts', 'verify-restored-backup-integrity.mjs'),
    'utf8'
  ).replace("from './lib/restored-backup-integrity.mjs'", "from './restored-backup-integrity.mjs'")
  writeFileSync(join(libOut, 'verify-restored-backup-integrity.mjs'), verifierCliSrc, 'utf8')
  writeFileSync(
    join(libOut, 'restored-backup-integrity.mjs'),
    readFileSync(join(repoRoot, 'scripts', 'lib', 'restored-backup-integrity.mjs'), 'utf8'),
    'utf8'
  )

  const ps1Wrapper = `[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RestoredProfileDir,
  [Parameter(Mandatory = $true)][string]$RestoredVaultDir,
  [string]$ManifestPath = '',
  [string]$SourcesRoot = '',
  [ValidateSet('Initial', 'Incremental')][string]$SnapshotStage = 'Incremental',
  [int]$ExpectedSchema = 35
)
$ErrorActionPreference = 'Stop'
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if ([string]::IsNullOrWhiteSpace($ManifestPath)) { $ManifestPath = Join-Path $scriptDir 'SOURCE-SHA256-MANIFEST.json' }
if ([string]::IsNullOrWhiteSpace($SourcesRoot)) { $SourcesRoot = Join-Path $scriptDir 'synthetic-sources' }
$cliScript = Join-Path $scriptDir 'lib\\verify-restored-backup-integrity.mjs'
$output = & node $cliScript '--restored-profile-dir' $RestoredProfileDir '--restored-vault-dir' $RestoredVaultDir '--manifest-path' $ManifestPath '--sources-root' $SourcesRoot '--snapshot-stage' $SnapshotStage.ToLowerInvariant() '--expected-schema' "$ExpectedSchema"
$nodeExitCode = $LASTEXITCODE
$outputText = ($output -join [Environment]::NewLine)
if ($outputText) { Write-Output $outputText }
if ($nodeExitCode -ne 0) { Write-Error "Restore integrity verification FAILED (exit code: $nodeExitCode)."; exit $nodeExitCode }
$parsed = $outputText | ConvertFrom-Json
if ($parsed.ok -ne $true) { Write-Error "Restore integrity verification reported ok=false."; exit 1 }
exit 0
`
  writeFileSync(join(safeOut, 'Verify-Restored-Integrity.ps1'), ps1Wrapper, 'utf8')

  if (purpose === 'physical_usb') {
    writeFileSync(join(safeOut, 'Run-Automated-USB-Acceptance.ps1'), buildUsbLauncherPs1(), 'utf8')
  } else {
    writeFileSync(
      join(safeOut, 'Run-Automated-Google-Drive-Acceptance.ps1'),
      buildGdriveLauncherPs1(),
      'utf8'
    )
    writeFileSync(
      join(safeOut, 'Run-Automated-Google-Drive-Acceptance.cmd'),
      `@echo off\r\nsetlocal\r\nTITLE PERSONAL VAULT - AUTOMATED LIVE GOOGLE DRIVE ACCEPTANCE\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Run-Automated-Google-Drive-Acceptance.ps1"\r\necho.\r\npause\r\nendlocal\r\n`,
      'utf8'
    )
  }

  const exePath = join(appOut, 'Personal Vault.exe')
  const manifest = {
    purpose,
    applicationCommitSha: appSha,
    verificationToolingCommitSha: gitHead(),
    createdAtIso: new Date().toISOString(),
    schemaVersion: 35,
    artifactHashes: {
      personalVaultExeSha256: existsSync(exePath) ? sha256File(exePath) : null,
      appUpdateYmlPresent: false,
      testModeJsonPresent: false
    },
    googleDriveEnabled: purpose === 'live_google_drive',
    autoUpdatesDisabled: true,
    autoBackupsDefault: 'disabled'
  }
  writeFileSync(
    join(safeOut, 'ENVIRONMENT-MANIFEST.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  )
}

function main() {
  const unpackedDir = getArg('--unpacked-dir')
  const usbOutDir = getArg('--usb-out-dir')
  const gdriveOutDir = getArg('--gdrive-out-dir')
  const sourcesDir = getArg('--sources-dir')
  const sourceManifestPath =
    getArg('--source-manifest') ||
    (sourcesDir ? join(dirname(resolve(sourcesDir)), 'SOURCE-SHA256-MANIFEST.json') : null)
  const appSha = getArg('--app-commit-sha') || gitHead()

  if (!unpackedDir || !usbOutDir || !gdriveOutDir || !sourcesDir || !sourceManifestPath) {
    console.error(
      'Usage: node scripts/stage-live-backup-acceptance-kits.mjs --unpacked-dir <dir> --usb-out-dir <dir> --gdrive-out-dir <dir> --sources-dir <dir> [--source-manifest <file>] [--app-commit-sha <sha>]'
    )
    process.exit(2)
  }

  if (resolve(usbOutDir).toLowerCase() === resolve(gdriveOutDir).toLowerCase()) {
    throw new Error('--usb-out-dir and --gdrive-out-dir must be separate independent directories')
  }

  stageOne({
    outDir: usbOutDir,
    purpose: 'physical_usb',
    unpackedDir: resolve(unpackedDir),
    sourcesDir: resolve(sourcesDir),
    sourceManifestPath: resolve(sourceManifestPath),
    appSha
  })
  stageOne({
    outDir: gdriveOutDir,
    purpose: 'live_google_drive',
    unpackedDir: resolve(unpackedDir),
    sourcesDir: resolve(sourcesDir),
    sourceManifestPath: resolve(sourceManifestPath),
    appSha
  })
  console.log(
    `[PASS] Staged independent USB (${usbOutDir}) and Google Drive (${gdriveOutDir}) kits`
  )
}

main()
