#!/usr/bin/env node
/**
 * Repeatable synthetic search performance benchmark (B8).
 * Measures 3,000, 15,000, and 30,000 video keyframe workloads, separating:
 *   - metadataSearchMs (duration/year/attention without embedding blobs)
 *   - identityFilterMs (identity search before/after limiting)
 *   - embeddingScanMs  (full/filtered CLIP 512-d cosine dot products)
 *   - eventLoopDelayMs (p50/p95/max via monitorEventLoopDelay)
 *   - memoryMB         (RSS and heapUsed)
 *
 * Usage:
 *   node scripts/benchmark-search-performance.mjs [--output-json=temp/search-bench.json]
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const eq = a.indexOf('=')
    if (eq === -1) return [a.replace(/^--/, ''), 'true']
    return [a.slice(2, eq), a.slice(eq + 1)]
  })
)

const repoRoot = resolve(import.meta.dirname, '..')
const outputJson = args['output-json']
  ? resolve(args['output-json'])
  : resolve(repoRoot, 'temp', 'search-perf-result.json')

mkdirSync(resolve(outputJson, '..'), { recursive: true })

const res = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vitest', 'run', 'tests/main/search-performance-benchmark.test.ts', '--testTimeout=180000'],
  {
    cwd: repoRoot,
    env: {
      ...process.env,
      PV_RUN_SEARCH_BENCH: '1',
      PV_SEARCH_BENCH_OUTPUT: outputJson
    },
    stdio: 'inherit',
    shell: process.platform === 'win32'
  }
)

if (res.status !== 0) {
  process.exit(res.status ?? 1)
}

console.log(readFileSync(outputJson, 'utf8'))
