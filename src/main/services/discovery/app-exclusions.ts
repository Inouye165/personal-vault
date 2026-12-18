import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { TestModeConfig } from '../../test-mode'

export interface AppInternalExclusionContext {
  readonly userDataDir: string
  readonly appPath?: string | null
  readonly execPath?: string | null
  readonly resourcesPath?: string | null
  readonly testModeConfig?: TestModeConfig
  readonly activeVaultPath?: string | null
  readonly backupDestinations?: readonly string[]
}

export type SourceRootValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code: 'app_internal_excluded'
      readonly message: string
      readonly matchedPath: string
    }

function normalizeForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  const trimmed =
    resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function canonicalizeSafe(rawPath: string): string {
  const abs = resolve(rawPath)
  try {
    if (existsSync(abs)) {
      return realpathSync.native(abs)
    }
  } catch {
    // Fall back to resolved absolute path when inaccessible or not yet created
  }
  return abs
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const normChild = normalizeForCompare(candidate)
  const normParent = normalizeForCompare(parent)
  if (normChild === normParent) return true
  const rel = relative(normParent, normChild)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a)
}

/**
 * Returns canonical paths for all application-owned directories that must never be
 * discovered or cataloged as personal photo/document sources.
 */
export function resolveAppInternalExcludedPaths(ctx: AppInternalExclusionContext): string[] {
  const rawPaths = new Set<string>()

  if (ctx.userDataDir) {
    rawPaths.add(ctx.userDataDir)
  }
  if (ctx.execPath) {
    rawPaths.add(dirname(ctx.execPath))
  }
  if (ctx.resourcesPath) {
    rawPaths.add(ctx.resourcesPath)
    rawPaths.add(dirname(ctx.resourcesPath))
  }
  if (ctx.appPath) {
    const cleanAppPath = ctx.appPath.replace(/[\\/]+app\.asar$/i, '')
    rawPaths.add(cleanAppPath)
    if (cleanAppPath.toLowerCase().endsWith(`${sep}resources`)) {
      rawPaths.add(dirname(cleanAppPath))
    }
  }
  if (ctx.activeVaultPath) {
    rawPaths.add(ctx.activeVaultPath)
  }
  if (ctx.backupDestinations) {
    for (const dest of ctx.backupDestinations) {
      if (dest && dest.trim().length > 0) {
        rawPaths.add(dest)
      }
    }
  }
  if (ctx.testModeConfig?.enabled) {
    const testRoot = ctx.testModeConfig.rootDir
    for (const internalDir of ['app', 'profile', 'vault', 'backups', 'logs', 'models', 'cache']) {
      rawPaths.add(join(testRoot, internalDir))
    }
  }

  const canonical = new Map<string, string>()
  for (const raw of rawPaths) {
    const c = canonicalizeSafe(raw)
    canonical.set(normalizeForCompare(c), c)
  }
  return Array.from(canonical.values())
}

/**
 * Validates that a user-selected scan root neither equals, lies inside, nor
 * contains Personal Vault's own executable, profile, catalog, models, logs,
 * vault, or backup folders.
 */
export function validateSourceRootNotAppInternal(
  rootPath: string,
  ctx: AppInternalExclusionContext
): SourceRootValidationResult {
  const canonicalRoot = canonicalizeSafe(rootPath)
  const excluded = resolveAppInternalExcludedPaths(ctx)

  // In TEST MODE, explicitly reject selecting the overall test root itself
  if (ctx.testModeConfig?.enabled) {
    const canonicalTestRoot = canonicalizeSafe(ctx.testModeConfig.rootDir)
    if (normalizeForCompare(canonicalRoot) === normalizeForCompare(canonicalTestRoot)) {
      return {
        ok: false,
        code: 'app_internal_excluded',
        matchedPath: canonicalTestRoot,
        message: 'Choose the sample photos and documents folder instead.'
      }
    }
  }

  for (const internalPath of excluded) {
    if (pathsOverlap(canonicalRoot, internalPath)) {
      return {
        ok: false,
        code: 'app_internal_excluded',
        matchedPath: internalPath,
        message: ctx.testModeConfig?.enabled
          ? 'Choose the sample photos and documents folder instead.'
          : "That folder contains Personal Vault's own files. Choose a folder with your photos or documents instead."
      }
    }
  }

  return { ok: true }
}
