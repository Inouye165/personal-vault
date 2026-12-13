/**
 * Computes the next strictly increasing SemVer release version and tag
 * for automated Windows releases on main.
 *
 * Usage:
 *   node scripts/compute-release-version.mjs [--existing-tags-file=tags.txt] [--existing-tags=v0.1.1,v0.1.2] [--override-version=0.2.0] [--github-output=path]
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const INITIAL_SHIPPED_BASELINE = [0, 1, 0]

function parseStrictSemver(raw) {
  const trimmed = String(raw ?? '').trim()
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(trimmed)
  if (!match) {
    return null
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  return [major, minor, patch]
}

function parseReleaseTag(rawTag) {
  const trimmed = String(rawTag ?? '').trim()
  const withoutPrefix = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed
  return parseStrictSemver(withoutPrefix)
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i]
    }
  }
  return 0
}

function formatSemver(tuple) {
  return `${tuple[0]}.${tuple[1]}.${tuple[2]}`
}

export function computeNextReleaseVersion({ baseVersion, existingTags = [], overrideVersion }) {
  const baseTuple = parseStrictSemver(baseVersion)
  if (!baseTuple) {
    throw new Error(`Invalid package.json SemVer baseVersion: "${String(baseVersion)}"`)
  }

  let highestExistingTag = null
  for (const rawTag of existingTags) {
    const parsed = parseReleaseTag(rawTag)
    if (!parsed) continue
    if (!highestExistingTag || compareSemver(parsed, highestExistingTag) > 0) {
      highestExistingTag = parsed
    }
  }

  const trimmedOverride = typeof overrideVersion === 'string' ? overrideVersion.trim() : ''
  if (trimmedOverride.length > 0) {
    const overrideTuple = parseStrictSemver(trimmedOverride)
    if (!overrideTuple) {
      throw new Error(`Invalid override SemVer version: "${trimmedOverride}" (expected X.Y.Z)`)
    }
    const minRequired = highestExistingTag ?? INITIAL_SHIPPED_BASELINE
    if (compareSemver(overrideTuple, minRequired) <= 0) {
      throw new Error(
        `Override version ${trimmedOverride} must be strictly greater than ${formatSemver(minRequired)}`
      )
    }
    const version = formatSemver(overrideTuple)
    return { version, tag: `v${version}` }
  }

  const effectiveFloor =
    highestExistingTag && compareSemver(highestExistingTag, INITIAL_SHIPPED_BASELINE) > 0
      ? highestExistingTag
      : INITIAL_SHIPPED_BASELINE

  const nextTuple =
    compareSemver(baseTuple, effectiveFloor) > 0
      ? baseTuple
      : [effectiveFloor[0], effectiveFloor[1], effectiveFloor[2] + 1]

  const version = formatSemver(nextTuple)
  return { version, tag: `v${version}` }
}

function parseCliArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq === -1) {
      out[arg.slice(2)] = 'true'
    } else {
      out[arg.slice(2, eq)] = arg.slice(eq + 1)
    }
  }
  return out
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2))
  const pkgPath = resolve(args['package-json'] ?? join(rootDir, 'package.json'))
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))

  const existingTags = []
  if (args['existing-tags-file']) {
    const raw = readFileSync(resolve(args['existing-tags-file']), 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed) existingTags.push(trimmed)
    }
  }
  if (args['existing-tags']) {
    for (const part of args['existing-tags'].split(',')) {
      const trimmed = part.trim()
      if (trimmed) existingTags.push(trimmed)
    }
  }

  const result = computeNextReleaseVersion({
    baseVersion: pkg.version,
    existingTags,
    overrideVersion: args['override-version']
  })

  if (args['github-output']) {
    appendFileSync(
      resolve(args['github-output']),
      `version=${result.version}\ntag=${result.tag}\n`,
      'utf8'
    )
  }

  console.log(JSON.stringify(result))
}
