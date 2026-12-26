// @vitest-environment node
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupStagedDocumentCopies,
  stageReadOnlyDocumentCopy
} from '../../src/main/services/documents/open-document'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) {
    try {
      for (const f of readdirSync(r)) chmodSync(join(r, f), 0o600)
    } catch {
      /* ignore */
    }
    rmSync(r, { recursive: true, force: true })
  }
})

function setup(content = 'vault document bytes') {
  const root = mkdtempSync(join(tmpdir(), 'pv-staging-'))
  roots.push(root)
  const vaultFile = join(root, 'vault-copy.pdf')
  writeFileSync(vaultFile, content)
  const tempRoot = join(root, 'staged')
  mkdirSync(tempRoot)
  const sha = createHash('sha256').update(content).digest('hex')
  return { root, vaultFile, tempRoot, sha }
}

const stage = (s: ReturnType<typeof setup>, safeName = 'report.pdf') =>
  stageReadOnlyDocumentCopy({
    tempRoot: s.tempRoot,
    prefix: s.sha.slice(0, 16),
    safeName,
    vaultFilePath: s.vaultFile,
    expectedSha256: s.sha
  })

describe('restored document staging', () => {
  it('concurrent opens of the same document converge on one intact read-only copy', async () => {
    const s = setup()
    const results = await Promise.all(Array.from({ length: 12 }, () => stage(s)))
    const paths = new Set(results.map((r) => r.path))
    expect(paths.size).toBe(1)
    const only = [...paths][0]!
    expect(readFileSync(only, 'utf8')).toBe('vault document bytes')
    expect(() => writeFileSync(only, 'x')).toThrow()
    expect(readdirSync(s.tempRoot).filter((n) => n.startsWith('.partial-'))).toEqual([])
    expect(readdirSync(s.tempRoot)).toHaveLength(1)
  })

  it('never overwrites an edited staged copy; opens a numbered copy instead', async () => {
    const s = setup()
    const first = await stage(s)
    chmodSync(first.path, 0o600)
    writeFileSync(first.path, 'edited by user')
    const second = await stage(s)
    expect(second.path).not.toBe(first.path)
    expect(readFileSync(first.path, 'utf8')).toBe('edited by user')
    expect(readFileSync(second.path, 'utf8')).toBe('vault document bytes')
  })

  it('refuses to stage when the vault copy does not match its recorded hash', async () => {
    const s = setup()
    writeFileSync(s.vaultFile, 'tampered')
    await expect(stage(s)).rejects.toThrow()
    expect(readdirSync(s.tempRoot)).toEqual([])
  })

  it('cleanup removes stale untouched and orphaned partial files but keeps edited copies', async () => {
    const s = setup()
    const untouched = await stage(s, 'a.pdf')
    const edited = await stage(s, 'b.pdf')
    chmodSync(edited.path, 0o600)
    writeFileSync(edited.path, 'edited by user')
    const orphan = join(s.tempRoot, '.partial-deadbeef')
    writeFileSync(orphan, 'half written')
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000)
    for (const p of [untouched.path, edited.path, orphan]) {
      chmodSync(p, 0o600)
      utimesSync(p, old, old)
    }
    const res = await cleanupStagedDocumentCopies(s.tempRoot)
    expect(res.keptEdited).toBe(1)
    expect(res.removed).toBe(2)
    expect(existsSync(untouched.path)).toBe(false)
    expect(existsSync(orphan)).toBe(false)
    expect(readFileSync(edited.path, 'utf8')).toBe('edited by user')
  })

  it('cleanup keeps recent copies that may still be open in another application', async () => {
    const s = setup()
    const recent = await stage(s)
    const res = await cleanupStagedDocumentCopies(s.tempRoot)
    expect(res.keptRecent).toBe(1)
    expect(existsSync(recent.path)).toBe(true)
  })
})
