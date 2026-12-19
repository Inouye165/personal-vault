import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  copyExternalTestFolder,
  previewExternalTestFolder
} from '../../src/main/services/test-mode-import'
import type { EnabledTestModeConfig } from '../../src/main/test-mode'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

describe('TEST MODE safe external test folder import', () => {
  let base: string
  let testRoot: string
  let profileDir: string
  let externalDir: string
  let testModeConfig: EnabledTestModeConfig
  const prodProfile = join(tmpdir(), 'pv-fake-prod-profile-' + Date.now())

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pv-tm-import-'))
    testRoot = join(base, 'sandbox')
    profileDir = join(testRoot, 'profile')
    externalDir = join(base, 'external-samples')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(join(testRoot, 'sources'), { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    testModeConfig = {
      enabled: true,
      label: 'TEST MODE',
      appName: 'Personal Vault TEST',
      rootDir: testRoot,
      userDataDir: profileDir,
      updatesDisabled: true,
      assertPathAllowed: (p) => p
    }
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('previews supported files read-only and ignores unsupported files', async () => {
    writeFileSync(join(externalDir, 'dog.jpg'), Buffer.from('jpeg-data'))
    writeFileSync(join(externalDir, 'notes.txt'), 'hello world')
    writeFileSync(join(externalDir, 'ignore.exe'), Buffer.from('binary'))

    const preview = await previewExternalTestFolder(externalDir, {
      testModeConfig,
      forbiddenRoots: [prodProfile]
    })

    expect(preview.ok).toBe(true)
    if (preview.ok) {
      expect(preview.supportedCount).toBe(2)
      expect(preview.skippedCount).toBe(1)
      expect(preview.folderName).toBe('external-samples')
    }
  })

  it('rejects forbidden production paths', async () => {
    mkdirSync(prodProfile, { recursive: true })
    try {
      const preview = await previewExternalTestFolder(prodProfile, {
        testModeConfig,
        forbiddenRoots: [prodProfile]
      })
      expect(preview.ok).toBe(false)
      if (!preview.ok) {
        expect(preview.error).toMatch(/protected|cannot be imported/i)
      }
    } finally {
      rmSync(prodProfile, { recursive: true, force: true })
    }
  })

  it('copies only supported files into isolated user-test-files and verifies SHA-256 without modifying originals', async () => {
    const photoBytes = Buffer.from('fake-photo-bytes-12345')
    const docBytes = Buffer.from('Sample warranty document text')
    writeFileSync(join(externalDir, 'beach.jpg'), photoBytes)
    writeFileSync(join(externalDir, 'warranty.txt'), docBytes)
    writeFileSync(join(externalDir, 'script.bat'), 'echo nope')

    const res = await copyExternalTestFolder(externalDir, {
      testModeConfig,
      forbiddenRoots: [prodProfile],
      confirmed: true
    })

    expect(res.success).toBe(true)
    expect(res.copiedCount).toBe(2)
    expect(res.skippedCount).toBe(1)
    expect(res.verifiedHashesCount).toBe(2)
    expect(res.destinationDir).toBeTruthy()
    // Windows can return an 8.3 alias for tmpdir(). Require the exact canonical parent.
    expect(dirname(realpathSync.native(res.destinationDir!))).toBe(
      join(realpathSync.native(testRoot), 'sources', 'user-test-files')
    )
    expect(existsSync(join(res.destinationDir!, 'script.bat'))).toBe(false)
    expect(sha256(readFileSync(join(res.destinationDir!, 'beach.jpg')))).toBe(sha256(photoBytes))
    expect(sha256(readFileSync(join(res.destinationDir!, 'warranty.txt')))).toBe(sha256(docBytes))
    // Original untouched
    expect(sha256(readFileSync(join(externalDir, 'beach.jpg')))).toBe(sha256(photoBytes))
  })

  it('refuses copying when confirmed is false', async () => {
    writeFileSync(join(externalDir, 'beach.jpg'), Buffer.from('x'))
    const res = await copyExternalTestFolder(externalDir, {
      testModeConfig,
      forbiddenRoots: [prodProfile],
      confirmed: false
    })
    expect(res.success).toBe(false)
    expect(res.copiedCount).toBe(0)
  })
})
