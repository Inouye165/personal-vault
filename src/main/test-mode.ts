import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export class TestModeConfigurationError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'TestModeConfigurationError'
  }
}

export class TestModeRestrictionError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'TestModeRestrictionError'
  }
}

export interface EnabledTestModeConfig {
  readonly enabled: true
  readonly label: 'TEST MODE'
  readonly appName: 'Personal Vault TEST'
  readonly rootDir: string
  readonly userDataDir: string
  readonly updatesDisabled: true
  assertPathAllowed(targetPath: string, purpose: string): string
}

export type TestModeConfig = { readonly enabled: false } | EnabledTestModeConfig

export interface ResolveTestModeOptions {
  readonly argv: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly productionUserDataDir: string
  readonly homeDir?: string
}

interface TestModeMarkerFile {
  readonly enabled?: boolean
  readonly testRoot?: string
  readonly userDataDir?: string
}

function getArgValue(argv: readonly string[], flagName: string): string | null {
  const prefix = `--${flagName}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length).trim() || null
    }
    if (arg === `--${flagName}` && i + 1 < argv.length) {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        return next.trim() || null
      }
    }
  }
  return null
}

function hasFlag(argv: readonly string[], flagName: string): boolean {
  return argv.some((arg) => arg === `--${flagName}` || arg.startsWith(`--${flagName}=`))
}

function normalizeForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  const trimmed =
    resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const normChild = normalizeForCompare(candidate)
  const normParent = normalizeForCompare(parent)
  if (normChild === normParent) return true
  const parentWithSep = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`
  return normChild.startsWith(parentWithSep)
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a)
}

function resolveCanonicalExistingDirectory(dirPath: string, label: string): string {
  if (!isAbsolute(dirPath)) {
    throw new TestModeConfigurationError(
      `TEST MODE refuses non-absolute ${label} path: "${dirPath}"`
    )
  }
  if (!existsSync(dirPath)) {
    throw new TestModeConfigurationError(
      `TEST MODE refuses startup because ${label} directory does not exist: "${dirPath}"`
    )
  }
  const st = lstatSync(dirPath)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    const real = realpathSync(dirPath)
    if (!statSync(real).isDirectory()) {
      throw new TestModeConfigurationError(
        `TEST MODE ${label} is not a valid directory: "${dirPath}"`
      )
    }
    return real
  }
  return realpathSync(dirPath)
}

function resolveCanonicalPathAllowingMissingTail(rawPath: string, purpose: string): string {
  if (!rawPath || !isAbsolute(rawPath)) {
    throw new TestModeRestrictionError(
      `TEST MODE requires an absolute path for ${purpose}; received "${rawPath}"`
    )
  }
  const abs = resolve(rawPath)
  const missingParts: string[] = []
  let current = abs
  while (true) {
    let hasLstat = true
    try {
      lstatSync(current)
    } catch {
      hasLstat = false
    }
    if (hasLstat) {
      let realBase: string
      try {
        realBase = realpathSync(current)
      } catch {
        throw new TestModeRestrictionError(
          `TEST MODE blocked broken symbolic link or junction for ${purpose}: "${rawPath}"`
        )
      }
      return missingParts.length === 0 ? realBase : join(realBase, ...missingParts.reverse())
    }
    const parent = dirname(current)
    if (parent === current) {
      throw new TestModeRestrictionError(
        `TEST MODE blocked ${purpose} because drive/root does not exist: "${rawPath}"`
      )
    }
    missingParts.push(basename(current))
    current = parent
  }
}

function canonicalizeForbiddenRoot(rawPath: string): string {
  try {
    if (existsSync(rawPath)) {
      return realpathSync(rawPath)
    }
  } catch {
    // Fall back to resolved normalized path when folder does not exist yet
  }
  return resolve(rawPath)
}

function buildForbiddenRoots(options: ResolveTestModeOptions): string[] {
  const roots = [options.productionUserDataDir, 'D:\\pv-stage-8d-trial']
  if (options.homeDir) {
    for (const sub of ['OneDrive', 'Pictures', 'Documents', 'Videos', 'Desktop', 'Downloads']) {
      roots.push(join(options.homeDir, sub))
    }
  }
  if (options.env.LOCALAPPDATA) {
    roots.push(join(options.env.LOCALAPPDATA, 'Programs', 'Personal Vault'))
  }
  return roots.map(canonicalizeForbiddenRoot)
}

function readMarkerFile(resourcesPath: string | undefined): TestModeMarkerFile | null {
  if (!resourcesPath) return null
  const markerPath = join(resourcesPath, 'test-mode.json')
  if (!existsSync(markerPath)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(markerPath, 'utf8'))
  } catch (err) {
    throw new TestModeConfigurationError(
      `Invalid TEST MODE configuration at "${markerPath}": ${err instanceof Error ? err.message : String(err)}`
    )
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new TestModeConfigurationError(
      `Invalid TEST MODE configuration object at "${markerPath}"`
    )
  }
  return parsed as TestModeMarkerFile
}

export function resolveTestModeConfig(options: ResolveTestModeOptions): TestModeConfig {
  const flagEnabled = hasFlag(options.argv, 'test-mode')
  const envEnabled = options.env.PV_TEST_MODE === '1'
  const marker = readMarkerFile(options.resourcesPath)
  const markerEnabled = marker?.enabled === true

  if (!flagEnabled && !envEnabled && !markerEnabled) {
    return { enabled: false }
  }

  const rawTestRoot =
    getArgValue(options.argv, 'test-root') ??
    options.env.PV_TEST_ROOT?.trim() ??
    (typeof marker?.testRoot === 'string' ? marker.testRoot.trim() : null)

  if (!rawTestRoot) {
    throw new TestModeConfigurationError(
      'TEST MODE is enabled without a valid --test-root directory. Refusing to fall back to production.'
    )
  }

  const canonicalRoot = resolveCanonicalExistingDirectory(rawTestRoot, 'testRoot')
  const forbiddenRoots = buildForbiddenRoots(options)

  for (const forbidden of forbiddenRoots) {
    if (pathsOverlap(canonicalRoot, forbidden)) {
      throw new TestModeConfigurationError(
        `TEST MODE root "${canonicalRoot}" overlaps protected production or real-library path "${forbidden}". Refusing startup.`
      )
    }
  }

  const rawUserDataDir =
    getArgValue(options.argv, 'user-data-dir') ??
    (typeof marker?.userDataDir === 'string' ? marker.userDataDir.trim() : null) ??
    join(canonicalRoot, 'profile')

  if (!isAbsolute(rawUserDataDir)) {
    throw new TestModeConfigurationError(
      `TEST MODE refuses non-absolute userDataDir: "${rawUserDataDir}"`
    )
  }

  let canonicalUserDataDir: string
  try {
    canonicalUserDataDir = resolveCanonicalPathAllowingMissingTail(rawUserDataDir, 'userData')
  } catch (err) {
    throw new TestModeConfigurationError(
      err instanceof Error ? err.message : `Invalid TEST MODE userDataDir: "${rawUserDataDir}"`
    )
  }

  if (!isSameOrInside(canonicalUserDataDir, canonicalRoot)) {
    throw new TestModeConfigurationError(
      `TEST MODE userData directory "${canonicalUserDataDir}" must stay strictly inside testRoot "${canonicalRoot}". Refusing to fall back to production.`
    )
  }

  for (const forbidden of forbiddenRoots) {
    if (pathsOverlap(canonicalUserDataDir, forbidden)) {
      throw new TestModeConfigurationError(
        `TEST MODE userData directory "${canonicalUserDataDir}" overlaps protected path "${forbidden}".`
      )
    }
  }

  const assertPathAllowed = (targetPath: string, purpose: string): string => {
    const canonicalTarget = resolveCanonicalPathAllowingMissingTail(targetPath, purpose)
    if (!isSameOrInside(canonicalTarget, canonicalRoot)) {
      throw new TestModeRestrictionError(
        `TEST MODE blocked ${purpose} outside test root "${canonicalRoot}": "${targetPath}"`
      )
    }
    for (const forbidden of forbiddenRoots) {
      if (pathsOverlap(canonicalTarget, forbidden)) {
        throw new TestModeRestrictionError(
          `TEST MODE blocked ${purpose} targeting protected location "${forbidden}": "${targetPath}"`
        )
      }
    }
    return canonicalTarget
  }

  return {
    enabled: true,
    label: 'TEST MODE',
    appName: 'Personal Vault TEST',
    rootDir: canonicalRoot,
    userDataDir: canonicalUserDataDir,
    updatesDisabled: true,
    assertPathAllowed
  }
}
