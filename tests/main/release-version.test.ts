// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeNextReleaseVersion } from '../../scripts/compute-release-version.mjs'

describe('Release version consistency (0.1.3)', () => {
  it('package.json and package-lock.json report 0.1.3 consistently', () => {
    const root = join(__dirname, '..', '..')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
    expect(pkg.version).toBe('0.1.3')
    expect(lock.version).toBe('0.1.3')
    expect(lock.packages?.['']?.version).toBe('0.1.3')
  })

  it('computeNextReleaseVersion resolves 0.1.3 against existing tags v0.1.1 and v0.1.2', () => {
    const result = computeNextReleaseVersion({
      baseVersion: '0.1.3',
      existingTags: ['v0.1.1', 'v0.1.2']
    })
    expect(result).toEqual({ version: '0.1.3', tag: 'v0.1.3' })
  })
})
