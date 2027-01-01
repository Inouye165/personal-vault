import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applySearchTestBarrier as prodBarrier } from '../../src/main/services/search-test-barrier.prod'
import { applySearchTestBarrier as testBarrier } from '../../src/main/services/search-test-barrier'

const dirs: string[] = []
const origEnv = {
  PV_TEST_MODE: process.env.PV_TEST_MODE,
  PV_TEST_ROOT: process.env.PV_TEST_ROOT,
  PV_TEST_SEARCH_BARRIER_DIR: process.env.PV_TEST_SEARCH_BARRIER_DIR
}

afterEach(() => {
  process.env.PV_TEST_MODE = origEnv.PV_TEST_MODE
  process.env.PV_TEST_ROOT = origEnv.PV_TEST_ROOT
  process.env.PV_TEST_SEARCH_BARRIER_DIR = origEnv.PV_TEST_SEARCH_BARRIER_DIR
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('production packaging hygiene — search-test-barrier', () => {
  it('ships a pure no-op production stub with zero fs or env access', async () => {
    const src = readFileSync(
      join(process.cwd(), 'src/main/services/search-test-barrier.prod.ts'),
      'utf8'
    )
    expect(src).not.toContain('node:fs')
    expect(src).not.toContain('process.env')
    await expect(prodBarrier('clip', 'mountain')).resolves.toBeUndefined()
  })

  it('wires production alias in electron.vite.config.ts and build-release.mjs', () => {
    const viteCfg = readFileSync(join(process.cwd(), 'electron.vite.config.ts'), 'utf8')
    expect(viteCfg).toContain('PV_PRODUCTION_RELEASE')
    expect(viteCfg).toContain('search-test-barrier.prod.ts')

    const buildRel = readFileSync(join(process.cwd(), 'scripts/build-release.mjs'), 'utf8')
    expect(buildRel).toContain("PV_PRODUCTION_RELEASE: '1'")

    const relWf = readFileSync(join(process.cwd(), '.github/workflows/release-windows.yml'), 'utf8')
    expect(relWf).toContain("PV_PRODUCTION_RELEASE: '1'")
  })

  it('ignores barrier config unless PV_TEST_MODE=1 and barrier dir is strictly inside PV_TEST_ROOT', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-barrier-hyg-'))
    const outside = mkdtempSync(join(tmpdir(), 'pv-barrier-out-'))
    dirs.push(root, outside)
    const insideBarrier = join(root, 'barriers')
    mkdirSync(insideBarrier, { recursive: true })
    const readyFile = join(insideBarrier, 'ready.txt')
    const outsideReady = join(outside, 'ready.txt')
    writeFileSync(
      join(insideBarrier, 'barriers.json'),
      JSON.stringify({ clip: { mountain: { readyFile } } }),
      'utf8'
    )
    writeFileSync(
      join(outside, 'barriers.json'),
      JSON.stringify({ clip: { mountain: { readyFile: outsideReady } } }),
      'utf8'
    )

    // 1. Without PV_TEST_MODE=1 -> completely inactive
    delete process.env.PV_TEST_MODE
    process.env.PV_TEST_ROOT = root
    process.env.PV_TEST_SEARCH_BARRIER_DIR = insideBarrier
    await testBarrier('clip', 'mountain')
    expect(existsSync(readyFile)).toBe(false)

    // 2. With PV_TEST_MODE=1 but barrier outside PV_TEST_ROOT -> blocked
    process.env.PV_TEST_MODE = '1'
    process.env.PV_TEST_SEARCH_BARRIER_DIR = outside
    await testBarrier('clip', 'mountain')
    expect(existsSync(outsideReady)).toBe(false)

    // 3. With PV_TEST_MODE=1 and barrier strictly inside PV_TEST_ROOT -> active
    process.env.PV_TEST_SEARCH_BARRIER_DIR = insideBarrier
    await testBarrier('clip', 'mountain')
    expect(existsSync(readyFile)).toBe(true)
  })

  it('refuses readyFile pointing outside PV_TEST_ROOT even when barrier dir is inside', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-barrier-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'pv-barrier-escape-'))
    dirs.push(root, outside)
    const insideBarrier = join(root, 'barriers')
    mkdirSync(insideBarrier, { recursive: true })
    const escapeFile = join(outside, 'escape.txt')
    writeFileSync(
      join(insideBarrier, 'barriers.json'),
      JSON.stringify({ clip: { mountain: { readyFile: escapeFile } } }),
      'utf8'
    )
    process.env.PV_TEST_MODE = '1'
    process.env.PV_TEST_ROOT = root
    process.env.PV_TEST_SEARCH_BARRIER_DIR = insideBarrier
    await expect(testBarrier('clip', 'mountain')).rejects.toThrow(/outside PV_TEST_ROOT/)
    expect(existsSync(escapeFile)).toBe(false)
  })

  it('strips test-barrier env vars and config references when built with PV_PRODUCTION_RELEASE=1', () => {
    if (process.env.PV_VERIFY_PROD_BUNDLE !== '1') {
      // Explicit production-bundle verification runs in CI / Step 5 with PV_VERIFY_PROD_BUNDLE=1
      // after `PV_PRODUCTION_RELEASE=1 npm run build` so normal test builds remain untouched.
      return
    }
    for (const file of ['out/main/search_worker.js', 'out/main/doc_search_worker.js']) {
      const content = readFileSync(join(process.cwd(), file), 'utf8')
      expect(content, `${file} leaked PV_TEST_SEARCH_BARRIER_DIR`).not.toContain(
        'PV_TEST_SEARCH_BARRIER_DIR'
      )
      expect(content, `${file} leaked barriers.json`).not.toContain('barriers.json')
    }
  })
})
