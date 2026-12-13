// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveModeConfig } from '../../scripts/build-release.mjs'
import { computeNextReleaseVersion } from '../../scripts/compute-release-version.mjs'
import { verifyReleaseBundle } from '../../scripts/verify-release-bundle.mjs'

const tempDirs: string[] = []

function makeBundleDir(version = '0.1.1') {
  const dir = mkdtempSync(join(tmpdir(), 'pv-bundle-test-'))
  tempDirs.push(dir)

  const exeName = `Personal-Vault-Setup-${version}.exe`
  const blockmapName = `${exeName}.blockmap`
  const exeBytes = Buffer.from(`fake-installer-binary-${version}`)
  const blockmapBytes = Buffer.from(`fake-blockmap-${version}`)

  writeFileSync(join(dir, exeName), exeBytes)
  writeFileSync(join(dir, blockmapName), blockmapBytes)

  const exeSha512 = createHash('sha512').update(exeBytes).digest('base64')
  const latestYml = [
    `version: ${version}`,
    'files:',
    `  - url: ${exeName}`,
    `    sha512: ${exeSha512}`,
    `    size: ${exeBytes.length}`,
    `path: ${exeName}`,
    `sha512: ${exeSha512}`,
    `releaseDate: '2026-11-22T12:00:00.000Z'`
  ].join('\n')
  writeFileSync(join(dir, 'latest.yml'), `${latestYml}\n`, 'utf8')

  const sums = [exeName, blockmapName, 'latest.yml']
    .map((name) => {
      const hex = createHash('sha256')
        .update(readFileSync(join(dir, name)))
        .digest('hex')
      return `${hex}  ${name}`
    })
    .join('\n')
  writeFileSync(join(dir, 'SHA256SUMS.txt'), `${sums}\n`, 'utf8')

  writeFileSync(
    join(dir, 'build-manifest.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        mode: 'rc',
        version,
        appId: 'com.personalvault.app',
        productName: 'Personal Vault',
        gitSha: 'deadbeef',
        artifacts: []
      },
      null,
      2
    ),
    'utf8'
  )

  return { dir, exeName, blockmapName }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Windows update bundle verification', () => {
  it('accepts a valid release bundle and enforces expected tag match', async () => {
    const { dir, exeName } = makeBundleDir('0.1.1')
    const verified = await verifyReleaseBundle(dir, { expectedTag: 'v0.1.1' })
    expect(verified.valid).toBe(true)
    expect(verified.version).toBe('0.1.1')
    expect(verified.exeFileName).toBe(exeName)

    await expect(verifyReleaseBundle(dir, { expectedTag: 'v0.1.2' })).rejects.toThrow(
      /does not match/i
    )
  })

  it('fails closed on tampered installer or SHA-256/SHA-512 mismatch', async () => {
    const { dir, exeName } = makeBundleDir('0.1.1')
    writeFileSync(join(dir, exeName), Buffer.from('tampered-binary-bytes-with-same-len'))
    await expect(verifyReleaseBundle(dir)).rejects.toThrow(/size|SHA-512|SHA-256/i)
  })
})

describe('Release feed configuration (resolveModeConfig)', () => {
  it('defaults --feed-provider=github to public GitHub Releases without requiring a token', () => {
    const cfg = resolveModeConfig(
      { mode: 'rc', version: '0.1.1', 'feed-provider': 'github' },
      '0.1.0'
    )
    expect(cfg.publish).toEqual([
      {
        provider: 'github',
        owner: 'Inouye165',
        repo: 'personal-vault',
        private: false
      }
    ])
    expect(cfg.feedSummary).toEqual({
      provider: 'github',
      owner: 'Inouye165',
      repo: 'personal-vault',
      private: false,
      url: 'https://github.com/Inouye165/personal-vault'
    })
  })

  it('supports opting into private GitHub Releases with --github-private=true', () => {
    const cfg = resolveModeConfig(
      {
        mode: 'rc',
        version: '0.1.1',
        'feed-provider': 'github',
        'github-private': 'true'
      },
      '0.1.0'
    )
    expect(cfg.publish).toEqual([
      {
        provider: 'github',
        owner: 'Inouye165',
        repo: 'personal-vault',
        private: true
      }
    ])
    expect(cfg.feedSummary.private).toBe(true)
  })

  it('keeps updates.invalid sentinel for --feed-provider=none and isolates preview builds', () => {
    const rcNone = resolveModeConfig(
      { mode: 'rc', version: '0.1.1', 'feed-provider': 'none' },
      '0.1.0'
    )
    expect(rcNone.appId).toBe('com.personalvault.app')
    expect(rcNone.publish).toEqual([
      {
        provider: 'generic',
        url: 'https://updates.invalid/personal-vault/win-x64'
      }
    ])

    const preview = resolveModeConfig({ mode: 'preview', pr: '23', 'run-number': '7' }, '0.1.0')
    expect(preview.appId).toBe('com.personalvault.preview')
    expect(preview.publish).toEqual([
      {
        provider: 'generic',
        url: 'https://updates.invalid/personal-vault/preview-disabled'
      }
    ])
  })
})

describe('Automated SemVer progression (computeNextReleaseVersion)', () => {
  it('starts at 0.1.1 when package.json is 0.1.0 and no prior release tags exist', () => {
    expect(computeNextReleaseVersion({ baseVersion: '0.1.0', existingTags: [] })).toEqual({
      version: '0.1.1',
      tag: 'v0.1.1'
    })
  })

  it('increments patch version sequentially above existing release tags', () => {
    expect(computeNextReleaseVersion({ baseVersion: '0.1.0', existingTags: ['v0.1.1'] })).toEqual({
      version: '0.1.2',
      tag: 'v0.1.2'
    })

    expect(
      computeNextReleaseVersion({
        baseVersion: '0.1.0',
        existingTags: ['v0.1.1', 'backup-2026', 'v0.1.4', 'notes-tag']
      })
    ).toEqual({
      version: '0.1.5',
      tag: 'v0.1.5'
    })
  })

  it('respects a higher package.json baseVersion and advances past matching tags', () => {
    expect(
      computeNextReleaseVersion({
        baseVersion: '0.2.0',
        existingTags: ['v0.1.1', 'v0.1.5']
      })
    ).toEqual({
      version: '0.2.0',
      tag: 'v0.2.0'
    })

    expect(
      computeNextReleaseVersion({
        baseVersion: '0.2.0',
        existingTags: ['v0.1.5', 'v0.2.0']
      })
    ).toEqual({
      version: '0.2.1',
      tag: 'v0.2.1'
    })
  })

  it('validates explicit override versions and rejects invalid, duplicate, or older versions', () => {
    expect(
      computeNextReleaseVersion({
        baseVersion: '0.1.0',
        existingTags: ['v0.1.1', 'v0.1.2'],
        overrideVersion: '0.2.0'
      })
    ).toEqual({
      version: '0.2.0',
      tag: 'v0.2.0'
    })

    expect(() =>
      computeNextReleaseVersion({
        baseVersion: '0.1.0',
        existingTags: ['v0.1.2'],
        overrideVersion: 'bad-ver'
      })
    ).toThrow(/semver/i)

    expect(() =>
      computeNextReleaseVersion({
        baseVersion: '0.1.0',
        existingTags: ['v0.1.2'],
        overrideVersion: '0.1.2'
      })
    ).toThrow(/greater/i)

    expect(() =>
      computeNextReleaseVersion({
        baseVersion: '0.1.0',
        existingTags: ['v0.1.3'],
        overrideVersion: '0.1.1'
      })
    ).toThrow(/greater/i)
  })
})
