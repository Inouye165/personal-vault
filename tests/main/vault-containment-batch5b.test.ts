/**
 * @vitest-environment node
 */
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

afterEach(() => {
  vi.resetModules()
  vi.doUnmock('node:fs')
  vi.doUnmock('node:fs/promises')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('vault containment sync/async parity & fail-closed behavior', () => {
  it('handles Windows 8.3 short paths identically in sync and async checks while rejecting escapes', async () => {
    const { assertPathContainedInVault, assertPathContainedInVaultAsync } =
      await import('../../src/main/services/vault/containment')
    const base = mkdtempSync(join(tmpdir(), 'pv-contain-'))
    tempDirs.push(base)
    const longVault = join(base, 'pv_long_vault_containment_test_dir')
    mkdirSync(join(longVault, 'files'), { recursive: true })
    writeFileSync(join(longVault, 'files', 'ok.jpg'), Buffer.from('ok'))

    let vaultAlias = longVault
    if (process.platform === 'win32') {
      const shortAlias = execSync(`for %I in ("${longVault}") do @echo %~sI`, {
        shell: 'cmd.exe',
        encoding: 'utf8'
      })
        .trim()
        .replace(/^"+|"+$/g, '')
      if (shortAlias && shortAlias.toLowerCase() !== longVault.toLowerCase()) {
        vaultAlias = shortAlias
      }
    }

    expect(() =>
      assertPathContainedInVault(vaultAlias, join(vaultAlias, 'files', 'ok.jpg'), 'vault file')
    ).not.toThrow()
    await expect(
      assertPathContainedInVaultAsync(vaultAlias, join(vaultAlias, 'files', 'ok.jpg'), 'vault file')
    ).resolves.toBeUndefined()

    expect(() =>
      assertPathContainedInVault(vaultAlias, join(base, 'escape.jpg'), 'escape file')
    ).toThrow(/outside vault boundary/i)
    await expect(
      assertPathContainedInVaultAsync(vaultAlias, join(base, 'escape.jpg'), 'escape file')
    ).rejects.toThrow(/outside vault boundary/i)
  })

  it('fails closed on non-ENOENT filesystem errors (EACCES) in both sync and async segment walks', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pv-contain-eacces-'))
    tempDirs.push(base)
    const vaultDir = join(base, 'vault')
    mkdirSync(join(vaultDir, 'files'), { recursive: true })
    const targetFile = join(vaultDir, 'files', 'sample.jpg')

    const makeEacces = () => {
      const err = new Error('permission denied') as NodeJS.ErrnoException
      err.code = 'EACCES'
      return err
    }

    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
      return {
        ...actual,
        lstatSync: (p: string) => {
          if (String(p).endsWith('sample.jpg')) throw makeEacces()
          return actual.lstatSync(p)
        }
      }
    })
    vi.doMock('node:fs/promises', async () => {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      return {
        ...actual,
        lstat: async (p: string) => {
          if (String(p).endsWith('sample.jpg')) throw makeEacces()
          return actual.lstat(p)
        }
      }
    })

    const { assertPathContainedInVault, assertPathContainedInVaultAsync } =
      await import('../../src/main/services/vault/containment')
    expect(() => assertPathContainedInVault(vaultDir, targetFile, 'vault file')).toThrow(
      /Cannot verify containment/i
    )
    await expect(
      assertPathContainedInVaultAsync(vaultDir, targetFile, 'vault file')
    ).rejects.toThrow(/Cannot verify containment/i)
  })
})
