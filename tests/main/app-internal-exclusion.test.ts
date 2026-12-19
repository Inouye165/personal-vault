import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  resolveAppInternalExcludedPaths,
  validateSourceRootNotAppInternal
} from '../../src/main/services/discovery/app-exclusions'
import { discoverFiles } from '../../src/main/services/discovery'
import { DEFAULT_SOFTWARE_CLUTTER_FILE_NAMES } from '../../src/main/services/discovery/policy'
import type { EnabledTestModeConfig } from '../../src/main/test-mode'

describe('app-internal exclusion and root validation', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pv-app-excl-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('excludes LICENSE.electron.txt and THIRD_PARTY_NOTICES.md as software clutter', () => {
    expect(DEFAULT_SOFTWARE_CLUTTER_FILE_NAMES).toContain('license.electron.txt')
    expect(DEFAULT_SOFTWARE_CLUTTER_FILE_NAMES).toContain('third_party_notices.md')
  })

  it('rejects selecting the TEST MODE root containing app internals with plain guidance', () => {
    const appDir = join(root, 'app')
    const profileDir = join(root, 'profile')
    const vaultDir = join(root, 'vault')
    const backupsDir = join(root, 'backups')
    const logsDir = join(root, 'logs')
    const sourcesDir = join(root, 'sources')
    for (const d of [appDir, profileDir, vaultDir, backupsDir, logsDir, sourcesDir]) {
      mkdirSync(d, { recursive: true })
    }

    const testModeConfig: EnabledTestModeConfig = {
      enabled: true,
      label: 'TEST MODE',
      appName: 'Personal Vault TEST',
      rootDir: root,
      userDataDir: profileDir,
      updatesDisabled: true,
      assertPathAllowed: (p) => p
    }

    const ctx = {
      userDataDir: profileDir,
      appPath: join(appDir, 'resources', 'app.asar'),
      execPath: join(appDir, 'Personal Vault TEST.exe'),
      resourcesPath: join(appDir, 'resources'),
      testModeConfig,
      activeVaultPath: vaultDir,
      backupDestinations: [backupsDir]
    }

    // Selecting the overall test root must fail with the plain-language instruction
    const rootResult = validateSourceRootNotAppInternal(root, ctx)
    expect(rootResult.ok).toBe(false)
    if (!rootResult.ok) {
      expect(rootResult.message).toBe('Choose the sample photos and documents folder instead.')
    }

    // Selecting profile directly must also fail
    const profileResult = validateSourceRootNotAppInternal(profileDir, ctx)
    expect(profileResult.ok).toBe(false)

    // Selecting app directory directly must also fail
    const appResult = validateSourceRootNotAppInternal(appDir, ctx)
    expect(appResult.ok).toBe(false)

    // Selecting the dedicated sources folder must pass
    const sourcesResult = validateSourceRootNotAppInternal(sourcesDir, ctx)
    expect(sourcesResult.ok).toBe(true)
  })

  it('rejects a production root that contains userDataDir or app directory', () => {
    const profileDir = join(root, 'pv-profile')
    const appDir = join(root, 'pv-app')
    const photosDir = join(root, 'my-photos')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(appDir, { recursive: true })
    mkdirSync(photosDir, { recursive: true })

    const ctx = {
      userDataDir: profileDir,
      appPath: appDir,
      execPath: join(appDir, 'Personal Vault.exe'),
      resourcesPath: join(appDir, 'resources'),
      testModeConfig: { enabled: false as const },
      activeVaultPath: null,
      backupDestinations: []
    }

    const parentResult = validateSourceRootNotAppInternal(root, ctx)
    expect(parentResult.ok).toBe(false)
    if (!parentResult.ok) {
      expect(parentResult.message).toMatch(/Personal Vault's own files/i)
    }

    expect(validateSourceRootNotAppInternal(photosDir, ctx).ok).toBe(true)
  })

  it('skips app-internal directories when passed as excludedPaths to discoverFiles', async () => {
    const appDir = join(root, 'app')
    const profileDir = join(root, 'profile')
    const sourcesDir = join(root, 'sources')
    mkdirSync(appDir, { recursive: true })
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(sourcesDir, { recursive: true })

    writeFileSync(join(appDir, 'LICENSE.electron.txt'), 'license text')
    writeFileSync(join(appDir, 'notes.txt'), 'internal app notes')
    writeFileSync(join(profileDir, 'readme.txt'), 'profile data')
    writeFileSync(join(sourcesDir, 'vacation.jpg'), 'fake jpg bytes')
    writeFileSync(join(sourcesDir, 'trip_notes.txt'), 'trip notes')

    const excludedPaths = resolveAppInternalExcludedPaths({
      userDataDir: profileDir,
      appPath: appDir,
      execPath: join(appDir, 'Personal Vault TEST.exe'),
      resourcesPath: join(appDir, 'resources'),
      testModeConfig: {
        enabled: true,
        label: 'TEST MODE',
        appName: 'Personal Vault TEST',
        rootDir: root,
        userDataDir: profileDir,
        updatesDisabled: true,
        assertPathAllowed: (p) => p
      }
    })

    const result = await discoverFiles({
      roots: [root],
      policy: { excludedPaths }
    })

    const foundNames = result.candidates.map((c) => c.fileName).sort()
    expect(foundNames).toEqual(['trip_notes.txt', 'vacation.jpg'])
  })
})
