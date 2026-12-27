#!/usr/bin/env node
/**
 * Reproducible generator for an isolated Personal Vault TEST MODE desktop demo
 * directory and double-click Windows `.cmd` launcher.
 *
 * Usage:
 *   node scripts/generate-isolated-test-launcher.mjs \
 *     --demo-root=D:\workspace\pv-audit-batch1-demo \
 *     --unpacked-dir=dist\win-unpacked \
 *     --launcher-name=Launch-Batch1-Test-Build.cmd \
 *     --label="Batch 1" \
 *     [--commit=<sha>] [--branch=<name>] [--skip-copy-app]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'

function parseArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq === -1) out[arg.slice(2)] = 'true'
    else out[arg.slice(2, eq)] = arg.slice(eq + 1)
  }
  return out
}

function sha256File(filePath) {
  if (!existsSync(filePath)) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function sanitizeCmdEcho(raw) {
  return String(raw)
    .replace(/[&|<>^%"\r\n]/g, ' ')
    .trim()
}
function tryGit(repoDir, gitArgs) {
  try {
    return execFileSync('git', ['-C', repoDir, ...gitArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return null
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = resolve(import.meta.dirname, '..')
  if (!args['demo-root']) {
    throw new Error('Missing required --demo-root=<path>')
  }
  const demoRoot = resolve(args['demo-root'])
  const unpackedDir = resolve(args['unpacked-dir'] ?? join(repoRoot, 'dist', 'win-unpacked'))
  const launcherName = args['launcher-name'] ?? 'Launch-Personal-Vault-Test.cmd'
  const label = args.label ?? 'Isolated Test Build'
  const skipCopyApp = args['skip-copy-app'] === 'true'
  const commit = args.commit ?? tryGit(repoRoot, ['rev-parse', 'HEAD']) ?? 'unknown'
  const branch = args.branch ?? tryGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'unknown'
  const gitDirtyRaw = tryGit(repoRoot, ['status', '--porcelain'])
  const isDirty = gitDirtyRaw !== null && gitDirtyRaw.length > 0

  const appDir = join(demoRoot, 'app')
  const userDataDir = join(demoRoot, 'user-data')
  const vaultDir = join(demoRoot, 'vault')
  const backupsDir = join(demoRoot, 'backups')
  const restoreTargetDir = join(demoRoot, 'restore-target')
  const sampleFilesDir = join(demoRoot, 'sample-files')

  for (const dir of [
    demoRoot,
    userDataDir,
    vaultDir,
    backupsDir,
    restoreTargetDir,
    sampleFilesDir
  ]) {
    mkdirSync(dir, { recursive: true })
  }

  if (!skipCopyApp) {
    if (!existsSync(join(unpackedDir, 'Personal Vault.exe'))) {
      throw new Error(`Missing unpacked app at "${unpackedDir}". Run "npm run build:unpack" first.`)
    }
    rmSync(appDir, { recursive: true, force: true })
    cpSync(unpackedDir, appDir, { recursive: true, force: true })
  }

  const exePath = join(appDir, 'Personal Vault.exe')
  if (!existsSync(exePath)) {
    throw new Error(`Missing executable at "${exePath}"`)
  }

  // Strip production updater feed metadata so isolated test builds never auto-update.
  const appUpdateYml = join(appDir, 'resources', 'app-update.yml')
  if (existsSync(appUpdateYml)) {
    rmSync(appUpdateYml, { force: true })
  }

  // Write BOM-free resources/test-mode.json matching src/main/test-mode.ts contract.
  const markerPath = join(appDir, 'resources', 'test-mode.json')
  const marker = {
    enabled: true,
    testRoot: demoRoot,
    userDataDir
  }
  writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8')

  // Generate launcher using PV_TEST_ROOT (matching src/main/test-mode.ts) + explicit CLI flags.
  // PV_LAUNCHER_FOREGROUND=1 allows automated verification scripts to attach to the exact same .cmd.
  const launcherPath = join(demoRoot, launcherName)
  const launcherLines = [
    '@echo off',
    'setlocal',
    'set "PV_DEMO_ROOT=%~dp0"',
    'if "%PV_DEMO_ROOT:~-1%"=="\\" set "PV_DEMO_ROOT=%PV_DEMO_ROOT:~0,-1%"',
    'set "PV_TEST_MODE=1"',
    'set "PV_TEST_ROOT=%PV_DEMO_ROOT%"',
    'set "PV_DISABLE_AUTO_UPDATE=1"',
    `echo Launching Personal Vault (${sanitizeCmdEcho(label)}) isolated TEST MODE build...`,
    `echo   Commit:  ${sanitizeCmdEcho(commit)}${isDirty ? ' (working-tree changes)' : ''}`,
    `echo   Branch:  ${sanitizeCmdEcho(branch)}`,
    'echo   Root:    %PV_TEST_ROOT%',
    'echo   Profile: %PV_DEMO_ROOT%\\user-data',
    'echo   Vault:   %PV_DEMO_ROOT%\\vault',
    'echo   Backups: %PV_DEMO_ROOT%\\backups',
    'echo   Restore: %PV_DEMO_ROOT%\\restore-target',
    'echo   Samples: %PV_DEMO_ROOT%\\sample-files',
    'if "%PV_LAUNCHER_FOREGROUND%"=="1" (',
    '  "%PV_DEMO_ROOT%\\app\\Personal Vault.exe" --test-mode --test-root="%PV_DEMO_ROOT%" --user-data-dir="%PV_DEMO_ROOT%\\user-data" %*',
    '  exit /b %ERRORLEVEL%',
    ')',
    'start "" "%PV_DEMO_ROOT%\\app\\Personal Vault.exe" --test-mode --test-root="%PV_DEMO_ROOT%" --user-data-dir="%PV_DEMO_ROOT%\\user-data" %*'
  ]
  writeFileSync(launcherPath, `${launcherLines.join('\r\n')}\r\n`, 'utf8')

  const artifacts = [
    { key: 'executable', rel: 'Personal Vault.exe' },
    { key: 'appAsar', rel: join('resources', 'app.asar') },
    { key: 'testModeMarker', rel: join('resources', 'test-mode.json') },
    { key: 'ffmpeg', rel: join('resources', 'bin', 'ffmpeg.exe') },
    { key: 'ffprobe', rel: join('resources', 'bin', 'ffprobe.exe') },
    { key: 'ffmpegManifest', rel: join('resources', 'bin', 'ffmpeg-manifest.json') }
  ]
  const hashes = {}
  for (const a of artifacts) {
    const full = join(appDir, a.rel)
    if (existsSync(full)) {
      hashes[a.key] = {
        path: a.rel.replace(/\\/g, '/'),
        byteSize: statSync(full).size,
        sha256: sha256File(full)
      }
    }
  }

  const manifestPath = join(demoRoot, 'BUILD-MANIFEST.json')
  const manifest = {
    label,
    branch,
    commit,
    workingTreeDirty: isDirty,
    generatedAtIso: new Date().toISOString(),
    demoRoot,
    launcherPath,
    envVars: {
      PV_TEST_MODE: '1',
      PV_TEST_ROOT: demoRoot,
      PV_DISABLE_AUTO_UPDATE: '1'
    },
    paths: {
      appDir,
      userDataDir,
      vaultDir,
      backupsDir,
      restoreTargetDir,
      sampleFilesDir
    },
    artifacts: hashes
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  console.log(
    JSON.stringify(
      {
        ok: true,
        demoRoot,
        launcherPath,
        manifestPath,
        commit,
        executableSha256: hashes.executable?.sha256 ?? null,
        appAsarSha256: hashes.appAsar?.sha256 ?? null
      },
      null,
      2
    )
  )
}

main()
