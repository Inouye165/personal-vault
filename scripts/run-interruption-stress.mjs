#!/usr/bin/env node
/**
 * Personal Vault — Deterministic Interruption & Fault-Injection Stress Suite (Batch 4, Part J)
 *
 * Verifies recovery integrity across:
 *   - Subprocess termination / interruption during backup, restore, and catalog recovery
 *   - Transient read errors (EACCES), disk full (ENOSPC), disconnected destination, rate limits
 *   - Original-file SHA-256 invariance, prior recovery-point usability, zero foreign cleanup
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const suites = [
  'tests/main/backup-catalog-recovery.test.ts',
  'tests/main/backup-integrity-fault-injection.test.ts',
  'tests/main/backup-recovery-hardening.test.ts',
  'tests/main/backup-staging-cleanup.test.ts',
  'tests/main/backup-google-drive-resilience.test.ts',
  'tests/main/vault-no-overwrite-regression.test.ts',
  'tests/main/audit-batch1-concurrency-updater.test.ts'
]

const res = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vitest', 'run', ...suites, '--reporter=dot'],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  }
)

process.exit(res.status ?? 1)
