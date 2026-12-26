// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeNextReleaseVersion } from '../../scripts/compute-release-version.mjs'

describe('Release version consistency (0.1.4)', () => {
  it('package.json and package-lock.json report 0.1.4 consistently', () => {
    const root = join(__dirname, '..', '..')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
    expect(pkg.version).toBe('0.1.4')
    expect(lock.version).toBe('0.1.4')
    expect(lock.packages?.['']?.version).toBe('0.1.4')
  })

  it('computeNextReleaseVersion resolves 0.1.4 against existing tags v0.1.1, v0.1.2 and v0.1.3', () => {
    const result = computeNextReleaseVersion({
      baseVersion: '0.1.4',
      existingTags: ['v0.1.1', 'v0.1.2', 'v0.1.3']
    })
    expect(result).toEqual({ version: '0.1.4', tag: 'v0.1.4' })
  })
})
