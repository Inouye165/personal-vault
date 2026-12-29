#!/usr/bin/env node
/**
 * Personal Vault — Fast Deterministic Performance Regression Gate (Batch 4, Part I)
 *
 * CI-safe (~15-30s) regression suite validating:
 *   - StagePerfProfiler sampling & zero-tick detection
 *   - AppWorkerBudget interactive priority & anti-starvation
 *   - Video keyframe vector cache parity & latency sanity
 *   - Search metadata-only & filtered query timing
 *   - Backup self-test streaming & orphan sweep safety
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const testFiles = [
  'tests/main/stage-perf-profiler.test.ts',
  'tests/main/audit-batch4-worker-budget-and-media-perf.test.ts',
  'tests/main/audit-batch4-search-parity-and-perf.test.ts',
  'tests/main/backup-self-test.test.ts'
]

const res = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vitest', 'run', ...testFiles, '--reporter=verbose'],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  }
)

process.exit(res.status ?? 1)
