// @vitest-environment node
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scanSourceRoots } from '../../src/main/services/discovery/scanner'
import {
  resolveTestModeConfig,
  TestModeConfigurationError,
  TestModeRestrictionError
} from '../../src/main/test-mode'
import { resolveFeedConfiguration } from '../../src/main/services/updater/coordinator'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Isolated TEST MODE configuration and enforcement', () => {
  it('stays disabled by default when no CLI flag, env var, or marker file is present', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const cfg = resolveTestModeConfig({
      argv: ['Personal Vault.exe'],
      env: {},
      resourcesPath: makeTempDir('pv-res-'),
      productionUserDataDir: prodProfile,
      homeDir: 'C:\\Users\\ExampleUser'
    })
    expect(cfg.enabled).toBe(false)
  })

  it('fails closed with no production fallback when --test-mode is set without a valid testRoot', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault TEST.exe', '--test-mode'],
        env: {},
        resourcesPath: makeTempDir('pv-res-'),
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('fails closed when marker file exists but has missing or invalid testRoot', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const resDir = makeTempDir('pv-res-')
    writeFileSync(join(resDir, 'test-mode.json'), JSON.stringify({ enabled: true }), 'utf8')
    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault TEST.exe'],
        env: {},
        resourcesPath: resDir,
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('fails closed when userDataDir escapes testRoot or points at the production profile', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const testRoot = makeTempDir('pv-test-root-')
    const outsideDir = makeTempDir('pv-outside-')

    expect(() =>
      resolveTestModeConfig({
        argv: [
          'Personal Vault TEST.exe',
          '--test-mode',
          `--test-root=${testRoot}`,
          `--user-data-dir=${outsideDir}`
        ],
        env: {},
        resourcesPath: makeTempDir('pv-res-'),
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)

    expect(() =>
      resolveTestModeConfig({
        argv: [
          'Personal Vault TEST.exe',
          '--test-mode',
          `--test-root=${testRoot}`,
          `--user-data-dir=${prodProfile}`
        ],
        env: {},
        resourcesPath: makeTempDir('pv-res-'),
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('fails closed when testRoot overlaps real user folders', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const homeDir = makeTempDir('pv-home-')
    const picturesDir = join(homeDir, 'Pictures')
    mkdirSync(picturesDir, { recursive: true })

    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault TEST.exe', '--test-mode', `--test-root=${picturesDir}`],
        env: {},
        resourcesPath: makeTempDir('pv-res-'),
        productionUserDataDir: prodProfile,
        homeDir
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('enforces sandbox containment and blocks production paths, traversal, and escaping junctions', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const testRoot = makeTempDir('pv-test-root-')
    const profileDir = join(testRoot, 'profile')
    const sourcesDir = join(testRoot, 'sources')
    const vaultDir = join(testRoot, 'vault')
    const outsideRealDir = makeTempDir('pv-real-library-')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(sourcesDir, { recursive: true })
    mkdirSync(vaultDir, { recursive: true })

    const cfg = resolveTestModeConfig({
      argv: [
        'Personal Vault TEST.exe',
        '--test-mode',
        `--test-root=${testRoot}`,
        `--user-data-dir=${profileDir}`
      ],
      env: {},
      resourcesPath: makeTempDir('pv-res-'),
      productionUserDataDir: prodProfile,
      homeDir: 'C:\\Users\\ExampleUser'
    })

    expect(cfg.enabled).toBe(true)
    if (!cfg.enabled) return
    expect(cfg.label).toBe('TEST MODE')
    expect(cfg.appName).toBe('Personal Vault TEST')
    expect(cfg.updatesDisabled).toBe(true)

    // Allowed paths inside testRoot
    expect(() => cfg.assertPathAllowed(sourcesDir, 'source folder')).not.toThrow()
    expect(() => cfg.assertPathAllowed(vaultDir, 'vault')).not.toThrow()
    expect(() =>
      cfg.assertPathAllowed(join(testRoot, 'backups', 'new-repo'), 'backup destination')
    ).not.toThrow()

    // Blocked paths outside testRoot or targeting production
    expect(() => cfg.assertPathAllowed(prodProfile, 'profile')).toThrow(TestModeRestrictionError)
    expect(() => cfg.assertPathAllowed(outsideRealDir, 'source folder')).toThrow(
      TestModeRestrictionError
    )
    expect(() =>
      cfg.assertPathAllowed(join(testRoot, '..', 'escaped-folder'), 'backup destination')
    ).toThrow(TestModeRestrictionError)

    // Junction escaping testRoot must also be blocked
    const junctionPath = join(testRoot, 'escape-junction')
    symlinkSync(outsideRealDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => cfg.assertPathAllowed(junctionPath, 'source folder')).toThrow(
      TestModeRestrictionError
    )
  })

  it('disables production updates in resolveFeedConfiguration when PV_TEST_MODE=1 even with GitHub app-update.yml', () => {
    const resDir = makeTempDir('pv-res-gh-')
    writeFileSync(
      join(resDir, 'app-update.yml'),
      'provider: github\nowner: Inouye165\nrepo: personal-vault\nprivate: false\n',
      'utf8'
    )
    const feed = resolveFeedConfiguration({
      isPackaged: true,
      resourcesPath: resDir,
      env: { PV_TEST_MODE: '1' }
    })
    expect(feed.configured).toBe(false)
    expect(feed.reason).toBe('test_mode_disabled')
  })

  it('refuses startup rather than falling back to production when Personal Vault TEST.exe runs with missing or corrupt marker', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const resDirMissing = makeTempDir('pv-res-empty-')

    expect(() =>
      resolveTestModeConfig({
        argv: ['D:\\workspace\\pv-test-env\\app\\Personal Vault TEST.exe'],
        execPath: 'D:\\workspace\\pv-test-env\\app\\Personal Vault TEST.exe',
        env: {},
        resourcesPath: resDirMissing,
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)

    const resDirDisabledMarker = makeTempDir('pv-res-disabled-')
    writeFileSync(
      join(resDirDisabledMarker, 'test-mode.json'),
      JSON.stringify({ enabled: false }),
      'utf8'
    )
    expect(() =>
      resolveTestModeConfig({
        argv: ['D:\\workspace\\pv-test-env\\app\\Personal Vault TEST.exe'],
        execPath: 'D:\\workspace\\pv-test-env\\app\\Personal Vault TEST.exe',
        env: {},
        resourcesPath: resDirDisabledMarker,
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)
  })

  it('rejects conflicting CLI testRoot vs marker testRoot and rejects UNC or relative paths', () => {
    const prodProfile = makeTempDir('pv-prod-profile-')
    const resDir = makeTempDir('pv-res-conflict-')
    const rootA = realpathSync(makeTempDir('pv-root-a-'))
    const rootB = realpathSync(makeTempDir('pv-root-b-'))
    writeFileSync(
      join(resDir, 'test-mode.json'),
      JSON.stringify({ enabled: true, testRoot: rootA }),
      'utf8'
    )

    expect(() =>
      resolveTestModeConfig({
        argv: ['Personal Vault TEST.exe', '--test-mode', `--test-root=${rootB}`],
        execPath: 'Personal Vault TEST.exe',
        env: {},
        resourcesPath: resDir,
        productionUserDataDir: prodProfile,
        homeDir: 'C:\\Users\\ExampleUser'
      })
    ).toThrow(TestModeConfigurationError)

    const cfg = resolveTestModeConfig({
      argv: ['Personal Vault TEST.exe', '--test-mode', `--test-root=${rootA}`],
      execPath: 'Personal Vault TEST.exe',
      env: {},
      resourcesPath: resDir,
      productionUserDataDir: prodProfile,
      homeDir: 'C:\\Users\\ExampleUser'
    })
    expect(cfg.enabled).toBe(true)
    if (!cfg.enabled) return

    expect(() => cfg.assertPathAllowed('\\\\server\\share\\photos', 'UNC path')).toThrow(
      TestModeRestrictionError
    )
    expect(() => cfg.assertPathAllowed('relative\\photos', 'relative path')).toThrow(
      TestModeRestrictionError
    )

    // Nested junction escaping testRoot must also be rejected
    const nestedDir = join(rootA, 'sources', 'sub')
    mkdirSync(nestedDir, { recursive: true })
    const nestedEscape = join(nestedDir, 'escape')
    symlinkSync(rootB, nestedEscape, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => cfg.assertPathAllowed(join(nestedEscape, 'photo.jpg'), 'nested file')).toThrow(
      TestModeRestrictionError
    )

    // Hard link creation probe kept harmless (hard links require same volume and mirror file contents, not dir escape)
    const insideFile = join(nestedDir, 'sample.txt')
    const secondHardLink = join(nestedDir, 'sample_link.txt')
    writeFileSync(insideFile, 'ok', 'utf8')
    linkSync(insideFile, secondHardLink)
    expect(() => cfg.assertPathAllowed(secondHardLink, 'inside hardlink')).not.toThrow()
  })

  it('excludes .pv-test-environment directories when production discovery scans a parent folder', async () => {
    const parentRoot = realpathSync(makeTempDir('pv-parent-scan-'))
    const realSub = join(parentRoot, 'real-folder')
    const testEnvDir = join(parentRoot, 'pv-test-env')
    const testSampleDir = join(testEnvDir, 'sources')
    mkdirSync(realSub, { recursive: true })
    mkdirSync(testSampleDir, { recursive: true })
    writeFileSync(join(realSub, 'real_photo.jpg'), 'fake-jpg', 'utf8')
    writeFileSync(join(testEnvDir, '.pv-test-environment'), '{}', 'utf8')
    writeFileSync(join(testSampleDir, 'synthetic_photo.jpg'), 'fake-jpg', 'utf8')

    const prevEnv = process.env.PV_TEST_MODE
    delete process.env.PV_TEST_MODE
    try {
      const candidates: string[] = []
      const skips: Array<{ path: string; reason: string }> = []
      for await (const ev of scanSourceRoots({ roots: [parentRoot] })) {
        if (ev.kind === 'candidate') candidates.push(ev.candidate.absolutePath)
        if (ev.kind === 'skip') skips.push({ path: ev.skip.path, reason: ev.skip.reason })
      }

      expect(candidates.some((p) => p.includes('real_photo.jpg'))).toBe(true)
      expect(candidates.some((p) => p.includes('synthetic_photo.jpg'))).toBe(false)
      expect(skips.some((s) => s.reason === 'test_environment_excluded')).toBe(true)
    } finally {
      if (prevEnv !== undefined) {
        process.env.PV_TEST_MODE = prevEnv
      }
    }
  })
})
