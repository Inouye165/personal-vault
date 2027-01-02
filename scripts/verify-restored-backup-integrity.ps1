[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RestoredProfileDir,
  [Parameter(Mandatory = $true)][string]$RestoredVaultDir,
  [Parameter(Mandatory = $true)][string]$ManifestPath,
  [Parameter(Mandatory = $true)][string]$SourcesRoot,
  [ValidateSet('Initial', 'Incremental')][string]$SnapshotStage = 'Incremental',
  [int]$ExpectedSchema = 35
)

$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path $PSScriptRoot 'verify-restored-backup-integrity.mjs'
if (-not (Test-Path -LiteralPath $scriptPath)) {
  Write-Error "Restore integrity verifier script not found: $scriptPath"
  exit 2
}

$output = & node $scriptPath `
  '--restored-profile-dir' $RestoredProfileDir `
  '--restored-vault-dir' $RestoredVaultDir `
  '--manifest-path' $ManifestPath `
  '--sources-root' $SourcesRoot `
  '--snapshot-stage' $SnapshotStage.ToLowerInvariant() `
  '--expected-schema' "$ExpectedSchema"

$nodeExitCode = $LASTEXITCODE
$outputText = ($output -join [Environment]::NewLine)
if ($outputText) {
  Write-Output $outputText
}

if ($nodeExitCode -ne 0) {
  Write-Error "Restore integrity verification FAILED (node exit code: $nodeExitCode)."
  exit $nodeExitCode
}

try {
  $parsed = $outputText | ConvertFrom-Json
} catch {
  Write-Error "Restore integrity verification produced unreadable JSON output."
  exit 1
}

if ($parsed.ok -ne $true) {
  Write-Error "Restore integrity verification reported ok=false."
  exit 1
}

exit 0
