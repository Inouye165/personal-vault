/**
 * Test-only deterministic synchronization barrier for search workers.
 * Completely inactive unless PV_TEST_SEARCH_BARRIER_DIR is set in the environment.
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

interface SearchBarrierRule {
  readonly readyFile?: string
  readonly gateFile?: string
  readonly failIfExists?: string
  readonly delayMs?: number
  readonly timeoutMs?: number
}

type SearchBarriersConfig = {
  readonly clip?: Record<string, SearchBarrierRule>
  readonly bge?: Record<string, SearchBarrierRule>
}

function canonicalizePath(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync.native(abs)
  } catch {
    const parent = dirname(abs)
    if (parent === abs) return abs
    return join(canonicalizePath(parent), basename(abs))
  }
}

function isContainedIn(candidate: string, root: string): boolean {
  const cCanon = canonicalizePath(candidate)
  const rCanon = canonicalizePath(root)
  const cNorm = process.platform === 'win32' ? cCanon.toLowerCase() : cCanon
  const rNorm = process.platform === 'win32' ? rCanon.toLowerCase() : rCanon
  const rel = relative(rNorm, cNorm)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

export async function applySearchTestBarrier(
  modality: 'clip' | 'bge',
  queryText: string,
  isAborted?: () => boolean
): Promise<void> {
  if (process.env.PV_TEST_MODE !== '1') return
  const barrierDir = process.env.PV_TEST_SEARCH_BARRIER_DIR
  const testRoot = process.env.PV_TEST_ROOT
  if (!barrierDir || !testRoot) return
  if (!isContainedIn(barrierDir, testRoot)) return

  const configPath = join(barrierDir, 'barriers.json')
  if (!isContainedIn(configPath, barrierDir) || !existsSync(configPath)) return

  let parsed: SearchBarriersConfig
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8')) as SearchBarriersConfig
  } catch {
    return
  }

  const key = queryText.trim().toLowerCase()
  const rule = parsed?.[modality]?.[key]
  if (!rule) return

  if (rule.failIfExists) {
    if (!isContainedIn(rule.failIfExists, testRoot)) {
      throw new Error(
        `Refusing test barrier failIfExists outside PV_TEST_ROOT: ${rule.failIfExists}`
      )
    }
    if (existsSync(rule.failIfExists)) {
      throw new Error(`Simulated ${modality} search worker failure`)
    }
  }

  if (rule.readyFile) {
    if (!isContainedIn(rule.readyFile, testRoot)) {
      throw new Error(`Refusing test barrier readyFile outside PV_TEST_ROOT: ${rule.readyFile}`)
    }
    writeFileSync(rule.readyFile, 'ready', 'utf8')
  }

  if (rule.delayMs && rule.delayMs > 0) {
    const end = Date.now() + rule.delayMs
    while (Date.now() < end) {
      if (isAborted?.()) {
        const err = new Error('CANCELLED: Search aborted during test delay')
        ;(err as Error & { code?: string }).code = 'CANCELLED'
        throw err
      }
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  if (rule.gateFile) {
    if (!isContainedIn(rule.gateFile, testRoot)) {
      throw new Error(`Refusing test barrier gateFile outside PV_TEST_ROOT: ${rule.gateFile}`)
    }
    const deadline = Date.now() + Math.min(60_000, Math.max(100, rule.timeoutMs ?? 12_000))
    while (!existsSync(rule.gateFile)) {
      if (isAborted?.()) {
        const err = new Error('CANCELLED: Search aborted while waiting at test barrier')
        ;(err as Error & { code?: string }).code = 'CANCELLED'
        throw err
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for test barrier gate file: ${rule.gateFile}`)
      }
      await new Promise((r) => setTimeout(r, 15))
    }
  }
}
