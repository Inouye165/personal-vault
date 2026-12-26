// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveTestModeConfig, TestModeConfigurationError } from '../../src/main/test-mode'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function makeDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pv-test-mode-${name}-`))
  tempRoots.push(dir)
  return dir
}

describe('Phase A1: TEST MODE isolation & fail-closed guarantees', () => {
  it('stays disabled for ordinary production launches with no flags, env, marker, or test identity', () => {
    const cfg = resolveTestModeConfig({
      argv: ['Personal Vault.exe'],
      env: {},
      execPath: 'C:\\Program Files\\Personal Vault\\Personal Vault.exe',
      appName: 'Personal Vault',
      homeDir: makeDir('prod-home'),
      productionUserDataDir: makeDir('prod-appdata'),
      resourcesPath: makeDir('prod-res')
    })
    expect(cfg.enabled).toBe(false)
  })

  it('activates TEST MODE strictly from resources/test-mode.json even on direct exe launch with no CLI flags', () => {
    const testRoot = makeDir('marker-root')
    const resourcesDir = makeDir('marker-res')
    const userDataDir = join(testRoot, 'profile')
    writeFileSync(
      join(resourcesDir, 'test-mode.json'),
      JSON.stringify({ enabled: true, testRoot, userDataDir })
    )
    const cfg = resolveTestModeConfig({
      argv: ['Personal Vault.exe'],
      env: {},
      execPath: join(testRoot, 'app', 'Personal Vault.exe'),
      appName: 'Personal Vault',
      homeDir: makeDir('marker-home'),
      productionUserDataDir: makeDir('marker-appdata'),
      resourcesPath: resourcesDir
    })
    expect(cfg.enabled).toBe(true)
    if (cfg.enabled) {
      expect(cfg.appName).toBe('Personal Vault TEST')
      expect(cfg.updatesDisabled).toBe(true)
      const expectedUserDataDir = join(realpathSync.native(testRoot), 'profile')
      expect(cfg.userDataDir.toLowerCase()).toBe(expectedUserDataDir.toLowerCase())
    }
  })

  it('fails closed when test-mode.json is corrupt or disabled', () => {
    const resourcesDir = makeDir('corrupt-res')
    writeFileSync(join(resourcesDir, 'test-mode.json'), '{not valid json')
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault.exe'],
        env: {},
        productionUserDataDir: makeDir('corrupt-prod'),
        resourcesPath: resourcesDir
      })
    ).toThrow(TestModeConfigurationError)

    writeFileSync(join(resourcesDir, 'test-mode.json'), JSON.stringify({ enabled: false }))
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault.exe'],
        env: {},
        productionUserDataDir: makeDir('disabled-prod'),
        resourcesPath: resourcesDir
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('fails closed when a TEST-named executable launches without a test root', () => {
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault TEST.exe'],
        env: {},
        execPath: 'D:\\trial\\Personal Vault TEST.exe',
        appName: 'Personal Vault TEST',
        productionUserDataDir: makeDir('noroot-prod'),
        resourcesPath: makeDir('no-marker')
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('fails closed on conflicting CLI --test-root and env PV_TEST_ROOT', () => {
    const rootA = makeDir('conflict-a')
    const rootB = makeDir('conflict-b')
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault.exe', '--test-mode', `--test-root=${rootA}`],
        env: { PV_TEST_MODE: '1', PV_TEST_ROOT: rootB },
        productionUserDataDir: makeDir('conflict-prod'),
        resourcesPath: makeDir('conflict-res')
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('refuses userDataDir outside testRoot', () => {
    const testRoot = makeDir('escape-root')
    const outsideDir = makeDir('escape-outside')
    expect(() =>
      resolveTestModeConfig({
        argv: [
          'Personal Vault.exe',
          '--test-mode',
          `--test-root=${testRoot}`,
          `--user-data-dir=${outsideDir}`
        ],
        env: {},
        homeDir: makeDir('escape-home'),
        productionUserDataDir: makeDir('escape-appdata'),
        resourcesPath: makeDir('escape-res')
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('normalizes case differences and rejects relative paths, traversal escapes, and production overlap', () => {
    const testRoot = makeDir('norm-root')
    const prodRoot = makeDir('norm-prod')
    const upperRoot = testRoot.toUpperCase()
    const cfg = resolveTestModeConfig({
      argv: ['Personal Vault.exe', '--test-mode', `--test-root=${upperRoot}`],
      env: { PV_TEST_MODE: '1', PV_TEST_ROOT: testRoot.toLowerCase() },
      homeDir: makeDir('norm-home'),
      productionUserDataDir: prodRoot,
      resourcesPath: makeDir('norm-res')
    })
    expect(cfg.enabled).toBe(true)

    // Relative userDataDir must fail closed
    expect(() =>
      resolveTestModeConfig({
        argv: [
          'Personal Vault.exe',
          '--test-mode',
          `--test-root=${testRoot}`,
          '--user-data-dir=profile'
        ],
        env: {},
        homeDir: makeDir('rel-home'),
        productionUserDataDir: prodRoot,
        resourcesPath: makeDir('rel-res')
      })
    ).toThrow(TestModeConfigurationError)

    // Directory traversal escaping testRoot must fail closed
    expect(() =>
      resolveTestModeConfig({
        argv: [
          'Personal Vault.exe',
          '--test-mode',
          `--test-root=${testRoot}`,
          `--user-data-dir=${join(testRoot, '..', 'escaped-profile')}`
        ],
        env: {},
        homeDir: makeDir('trav-home'),
        productionUserDataDir: prodRoot,
        resourcesPath: makeDir('trav-res')
      })
    ).toThrow(TestModeConfigurationError)

    // Production userDataDir overlap must fail closed
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault.exe', '--test-mode', `--test-root=${prodRoot}`],
        env: {},
        homeDir: makeDir('overlap-home'),
        productionUserDataDir: prodRoot,
        resourcesPath: makeDir('overlap-res')
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('fails closed when build-time test identity is compiled in even if marker is removed and exe is renamed', () => {
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault.exe'],
        env: {},
        execPath: 'C:\\Temp\\Personal Vault.exe',
        appName: 'Personal Vault',
        buildIsTest: true,
        productionUserDataDir: makeDir('build-id-prod'),
        resourcesPath: makeDir('build-id-empty-res')
      })
    ).toThrow(TestModeConfigurationError)
  })
})
