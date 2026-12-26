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

declare const __PV_BUILD_IS_TEST__: boolean | undefined

export interface ResolveTestModeOptions {
  readonly argv: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly productionUserDataDir: string
  readonly homeDir?: string
  readonly execPath?: string
  readonly appName?: string
  readonly buildIsTest?: boolean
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

function isUncPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  return trimmed.startsWith('\\\\') || trimmed.startsWith('//')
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
  if (!dirPath || isUncPath(dirPath) || !isAbsolute(dirPath)) {
    throw new TestModeConfigurationError(
      `TEST MODE refuses unsupported or non-absolute ${label} path: "${dirPath}".`
    )
  }
  if (!existsSync(dirPath)) {
    throw new TestModeConfigurationError(
      `TEST MODE cannot start because ${label} directory does not exist: "${dirPath}".`
    )
  }
  const st = lstatSync(dirPath)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    const real = realpathSync.native(dirPath)
    if (!statSync(real).isDirectory()) {
      throw new TestModeConfigurationError(
        `TEST MODE ${label} is not a valid directory: "${dirPath}".`
      )
    }
    return real
  }
  return realpathSync.native(dirPath)
}

function resolveCanonicalPathAllowingMissingTail(rawPath: string, purpose: string): string {
  if (!rawPath || isUncPath(rawPath) || !isAbsolute(rawPath)) {
    throw new TestModeRestrictionError(
      `TEST MODE blocked ${purpose}: please choose a local folder inside the test sandbox.`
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
        realBase = realpathSync.native(current)
      } catch {
        throw new TestModeRestrictionError(
          `TEST MODE blocked ${purpose} because it contains a broken link: "${rawPath}".`
        )
      }
      return missingParts.length === 0 ? realBase : join(realBase, ...missingParts.reverse())
    }
    const parent = dirname(current)
    if (parent === current) {
      throw new TestModeRestrictionError(
        `TEST MODE blocked ${purpose} because its drive or folder root is unavailable: "${rawPath}".`
      )
    }
    missingParts.push(basename(current))
    current = parent
  }
}

function canonicalizeForbiddenRoot(rawPath: string): string {
  try {
    if (existsSync(rawPath)) {
      return realpathSync.native(rawPath)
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

function hasTestBuildIdentity(execPath?: string, appName?: string): boolean {
  if (execPath) {
    const exeStem = basename(execPath, '.exe')
    if (/\btest\b/i.test(exeStem)) {
      return true
    }
  }
  if (appName && /\btest\b/i.test(appName)) {
    return true
  }
  return false
}

function readMarkerFile(resourcesPath: string | undefined): {
  readonly present: boolean
  readonly marker: TestModeMarkerFile | null
} {
  if (!resourcesPath) return { present: false, marker: null }
  const markerPath = join(resourcesPath, 'test-mode.json')
  if (!existsSync(markerPath)) return { present: false, marker: null }
  let parsed: unknown
  try {
    const raw = readFileSync(markerPath, 'utf8').replace(/^\uFEFF/, '')
    parsed = JSON.parse(raw)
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
  return { present: true, marker: parsed as TestModeMarkerFile }
}

export function resolveTestModeConfig(options: ResolveTestModeOptions): TestModeConfig {
  const flagEnabled = hasFlag(options.argv, 'test-mode')
  const envEnabled = options.env.PV_TEST_MODE === '1'
  const markerState = readMarkerFile(options.resourcesPath)
  const testBuildIdentity =
    options.buildIsTest === true ||
    (options.buildIsTest === undefined &&
      typeof __PV_BUILD_IS_TEST__ === 'boolean' &&
      __PV_BUILD_IS_TEST__) ||
    hasTestBuildIdentity(options.execPath, options.appName)

  if (!flagEnabled && !envEnabled && !markerState.present && !testBuildIdentity) {
    return { enabled: false }
  }

  if (markerState.present && markerState.marker?.enabled !== true) {
    throw new TestModeConfigurationError(
      'TEST MODE configuration file exists but is disabled or incomplete. Refusing to start in production mode.'
    )
  }

  const cliTestRoot = getArgValue(options.argv, 'test-root')
  const envTestRoot = options.env.PV_TEST_ROOT?.trim() || null
  if (cliTestRoot && envTestRoot) {
    const canonicalCliRoot = resolveCanonicalExistingDirectory(cliTestRoot, 'CLI testRoot')
    const canonicalEnvRoot = resolveCanonicalExistingDirectory(envTestRoot, 'env PV_TEST_ROOT')
    if (normalizeForCompare(canonicalCliRoot) !== normalizeForCompare(canonicalEnvRoot)) {
      throw new TestModeConfigurationError(
        `Conflicting TEST MODE folders specified via CLI and environment ("${canonicalCliRoot}" vs "${canonicalEnvRoot}"). Refusing startup.`
      )
    }
  }
  const cliOrEnvTestRoot = cliTestRoot ?? envTestRoot ?? null
  const markerTestRoot =
    typeof markerState.marker?.testRoot === 'string' &&
    markerState.marker.testRoot.trim().length > 0
      ? markerState.marker.testRoot.trim()
      : null

  const rawTestRoot = cliOrEnvTestRoot ?? markerTestRoot
  if (!rawTestRoot) {
    throw new TestModeConfigurationError(
      'TEST MODE cannot start without an isolated test sandbox folder. Refusing to fall back to production.'
    )
  }

  const canonicalRoot = resolveCanonicalExistingDirectory(rawTestRoot, 'testRoot')
  if (cliOrEnvTestRoot && markerTestRoot) {
    const canonicalMarkerRoot = resolveCanonicalExistingDirectory(markerTestRoot, 'marker testRoot')
    if (normalizeForCompare(canonicalRoot) !== normalizeForCompare(canonicalMarkerRoot)) {
      throw new TestModeConfigurationError(
        `Conflicting TEST MODE folders specified ("${canonicalRoot}" vs "${canonicalMarkerRoot}"). Refusing startup.`
      )
    }
  }

  const forbiddenRoots = buildForbiddenRoots(options)
  for (const forbidden of forbiddenRoots) {
    if (pathsOverlap(canonicalRoot, forbidden)) {
      throw new TestModeConfigurationError(
        `TEST MODE root "${canonicalRoot}" overlaps protected production or real-library path "${forbidden}". Refusing startup.`
      )
    }
  }

  const cliUserDataDir = getArgValue(options.argv, 'user-data-dir')
  const markerUserDataDir =
    typeof markerState.marker?.userDataDir === 'string' &&
    markerState.marker.userDataDir.trim().length > 0
      ? markerState.marker.userDataDir.trim()
      : null
  const rawUserDataDir = cliUserDataDir ?? markerUserDataDir ?? join(canonicalRoot, 'profile')

  if (isUncPath(rawUserDataDir) || !isAbsolute(rawUserDataDir)) {
    throw new TestModeConfigurationError(
      `TEST MODE refuses unsupported or non-absolute userDataDir: "${rawUserDataDir}"`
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

  if (cliUserDataDir && markerUserDataDir) {
    let canonicalMarkerUserDataDir: string
    try {
      canonicalMarkerUserDataDir = resolveCanonicalPathAllowingMissingTail(
        markerUserDataDir,
        'marker userData'
      )
    } catch (err) {
      throw new TestModeConfigurationError(
        err instanceof Error
          ? err.message
          : `Invalid TEST MODE marker userDataDir: "${markerUserDataDir}"`
      )
    }
    if (
      normalizeForCompare(canonicalUserDataDir) !== normalizeForCompare(canonicalMarkerUserDataDir)
    ) {
      throw new TestModeConfigurationError(
        `Conflicting TEST MODE profile folders specified ("${canonicalUserDataDir}" vs "${canonicalMarkerUserDataDir}"). Refusing startup.`
      )
    }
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
