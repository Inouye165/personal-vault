// @vitest-environment node
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog'
import { CURRENT_SCHEMA_VERSION } from '../../src/main/services/catalog/migrations'

it('checks the actual installer fixture after migration and detects a changed hash', () => {
  const { createOlderV1Profile, verifyMigratedProfile, verifyInstalledSchema } = createRequire(
    import.meta.url
  )('../../scripts/verify-installer-windows.mjs')
  const root = mkdtempSync(join(tmpdir(), 'installer profile '))
  try {
    const profile = join(root, 'profile')
    const photo = join(root, 'sunny-mountain.png')
    writeFileSync(photo, 'fixture')
    const hash = createHash('sha256').update('fixture').digest('hex')
    createOlderV1Profile(profile, root, photo, hash)
    const catalogPath = join(profile, 'vault-catalog.db')
    expect(() => verifyMigratedProfile(catalogPath, photo, hash)).toThrow(/schema version/)
    CatalogDatabase.open({ catalogPath }).close()
    expect(verifyMigratedProfile(catalogPath, photo, hash)).toBe(CURRENT_SCHEMA_VERSION)
    for (const version of [null, CURRENT_SCHEMA_VERSION + 1, String(CURRENT_SCHEMA_VERSION)]) {
      expect(() => verifyInstalledSchema(version)).toThrow(/schema version/)
    }
    expect(() => verifyMigratedProfile(catalogPath, photo + 'x', hash)).toThrow(/photo/)
    const db = new DatabaseSync(catalogPath)
    try {
      db.prepare('UPDATE hash_observations SET sha256 = ?').run('0'.repeat(64))
    } finally {
      db.close()
    }
    expect(() => verifyMigratedProfile(catalogPath, photo, hash)).toThrow(/photo/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('requires the packaged bridge to confirm the selected test root', () => {
  const { verifyTestLaunch } = createRequire(import.meta.url)(
    '../../scripts/verify-installer-windows.mjs'
  )
  const info = { isPackaged: true, testMode: { enabled: true, rootDir: tmpdir() } }
  verifyTestLaunch(info, tmpdir())
  expect(() => verifyTestLaunch(info, process.cwd())).toThrow(/root/)
  expect(() => verifyTestLaunch({ isPackaged: true }, tmpdir())).toThrow(/test mode/)
  expect(() => verifyTestLaunch({ ...info, isPackaged: false }, tmpdir())).toThrow(/packaged/)
})
