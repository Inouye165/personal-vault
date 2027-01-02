#!/usr/bin/env node
/**
 * Compiles and executes `scripts/lib/backup-storage-bench-entry.ts` using esbuild
 * (shipped with Vite) to measure exact SQLite dbstat bytes and physical backup
 * repository growth across scenarios A, B, D, G (8k), and H (100/732 cycles).
 *
 * Usage:
 *   node scripts/benchmark-backup-storage-growth.mjs --phase=before --cycles=100
 *   node scripts/benchmark-backup-storage-growth.mjs --phase=after --cycles=732
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

const repoRoot = resolve(import.meta.dirname, '..')
const tempBase = join(repoRoot, 'temp')
mkdirSync(tempBase, { recursive: true })
const tmpOut = mkdtempSync(join(tempBase, 'pv-bkp-bench-build-'))
const outFile = join(tmpOut, 'bench.cjs')

try {
  await build({
    entryPoints: [join(repoRoot, 'scripts', 'lib', 'backup-storage-bench-entry.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    logLevel: 'warning'
  })
  const extraArgs = [...process.argv.slice(2), `--repo-root=${repoRoot}`]
  const res = spawnSync(process.execPath, [outFile, ...extraArgs], {
    cwd: repoRoot,
    stdio: 'inherit'
  })
  process.exitCode = res.status ?? 1
} finally {
  rmSync(tmpOut, { recursive: true, force: true })
}
