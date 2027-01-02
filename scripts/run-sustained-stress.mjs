#!/usr/bin/env node
/**
 * Personal Vault — Genuine Multi-Hour Sustained Concurrent Workload Runner (Batch 4, Part J)
 *
 * Executes real elapsed wall-clock mixed library workloads (never clock-faked):
 * - Scanning new synthetic folders, hashing, importing
 * - Photo/document/video browsing & structured/semantic/People&Pets queries
 * - Incremental backups, backup verification, isolated restores, cancellations
 * - Simulated application restarts (catalog close/reopen + WAL passive checkpoint)
 * - Idle recovery period to detect retained memory or handle growth
 *
 * Emits privacy-safe JSONL telemetry at `--interval-seconds` intervals with RSS, heap,
 * external buffers, CPU usage, event-loop delay (p50/p95/p99/max), DB/WAL sizes,
 * workload counts, and errors. Verifies original-file invariance and recovery-point
 * integrity on completion.
 *
 * Usage:
 *   npm run stress:sustained -- --duration-minutes=125 --idle-recovery-minutes=5 --output-dir=temp/sustained-2h-run
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statfsSync } from 'node:fs'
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

function getFreeBytes(targetPath) {
  let cur = resolve(targetPath)
  while (!existsSync(cur)) {
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
  }
  const st = statfsSync(cur, { bigint: true })
  return Number(st.bavail * st.bsize)
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const durationMinutes = Number(args['duration-minutes'] ?? 2)
  const idleRecoveryMinutes = Number(args['idle-recovery-minutes'] ?? 0.5)
  const intervalSeconds = Number(args['interval-seconds'] ?? 60)
  const keepWorkdir = args['keep-workdir'] === 'true'
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    throw new Error(`Invalid --duration-minutes: ${String(args['duration-minutes'])}`)
  }
  if (!Number.isFinite(idleRecoveryMinutes) || idleRecoveryMinutes < 0) {
    throw new Error(`Invalid --idle-recovery-minutes: ${String(args['idle-recovery-minutes'])}`)
  }
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5) {
    throw new Error(`Invalid --interval-seconds: ${String(args['interval-seconds'])}`)
  }

  const repoRoot = resolve(import.meta.dirname, '..')
  const outputDir = resolve(args['output-dir'] ?? join(repoRoot, 'temp', 'sustained-stress-run'))
  mkdirSync(outputDir, { recursive: true })

  // Safety disk headroom preflight (>= 15 GiB free)
  const freeGiB = getFreeBytes(outputDir) / 1024 ** 3
  if (freeGiB < 15) {
    throw new Error(
      `Insufficient free disk space for sustained stress test: free=${freeGiB.toFixed(2)} GiB, required>=15.00 GiB`
    )
  }

  const totalTimeoutMs = Math.ceil((durationMinutes + idleRecoveryMinutes + 15) * 60_000)
  console.log(
    `[stress:sustained] starting duration=${durationMinutes}m idle=${idleRecoveryMinutes}m interval=${intervalSeconds}s freeGiB=${freeGiB.toFixed(2)} outputDir=${outputDir}`
  )

  const res = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    [
      'vitest',
      'run',
      'tests/main/sustained-concurrent-stress.test.ts',
      `--testTimeout=${totalTimeoutMs}`,
      '--reporter=verbose'
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        PV_RUN_SUSTAINED_STRESS: '1',
        PV_SUSTAINED_DURATION_MIN: String(durationMinutes),
        PV_SUSTAINED_IDLE_MIN: String(idleRecoveryMinutes),
        PV_SUSTAINED_INTERVAL_SEC: String(intervalSeconds),
        PV_SUSTAINED_OUTPUT_DIR: outputDir,
        PV_SUSTAINED_KEEP_WORKDIR: keepWorkdir ? '1' : '0'
      },
      stdio: 'inherit',
      shell: process.platform === 'win32'
    }
  )

  if (res.status !== 0) {
    process.exit(res.status ?? 1)
  }

  const summaryPath = join(outputDir, 'summary.json')
  if (existsSync(summaryPath)) {
    console.log('[stress:sustained] SUMMARY:')
    console.log(readFileSync(summaryPath, 'utf8'))
  }
}

main()
