/**
 * Personal Vault — Vault Path Containment & Security (Stage 4)
 */

import { lstatSync, realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { isPathContainedInRoot } from '../hashing/path-security'
import { VaultOverlapError } from './errors'

/**
 * Ensures that a target path is strictly contained within the canonical vault root
 * and that no existing path segment along the traversal is a symlink or junction redirection.
 */
export function assertPathContainedInVault(
  vaultPath: string,
  targetPath: string,
  contextDesc = 'path'
): void {
  let canonicalVault: string
  try {
    canonicalVault = realpathSync.native(vaultPath)
  } catch {
    canonicalVault = resolve(vaultPath)
  }

  const resolvedVault = resolve(vaultPath)
  const resolvedTarget = resolve(targetPath)
  const candidateTarget = isPathContainedInRoot(resolvedVault, resolvedTarget)
    ? resolve(canonicalVault, relative(resolvedVault, resolvedTarget))
    : resolvedTarget

  // 1. Textual / normalized containment verification
  if (!isPathContainedInRoot(canonicalVault, candidateTarget)) {
    throw new VaultOverlapError(
      `${contextDesc} "${targetPath}" resolves outside vault boundary "${canonicalVault}"`
    )
  }

  // 2. Walk path segments from canonicalVault to candidateTarget checking for symlinks/junctions
  const rel = relative(canonicalVault, candidateTarget)
  if (rel && rel !== '.' && !rel.startsWith('..')) {
    const parts = rel.split(sep)
    let current = canonicalVault
    for (const part of parts) {
      current = resolve(current, part)
      try {
        const st = lstatSync(current)
        if (st.isSymbolicLink()) {
          throw new VaultOverlapError(
            `Symlink or junction redirection rejected inside vault for ${contextDesc}: "${current}"`
          )
        }

        // Verify realpath of existing directory/file doesn't redirect outside vault root
        const realCurrent = realpathSync.native(current)
        if (!isPathContainedInRoot(canonicalVault, realCurrent)) {
          throw new VaultOverlapError(
            `Path redirection rejected inside vault: "${current}" resolves outside vault boundary`
          )
        }
      } catch (err) {
        if (err instanceof VaultOverlapError) throw err
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          continue
        }
        throw new VaultOverlapError(
          `Cannot verify containment for ${contextDesc} at "${current}": ${(err as Error).message}`
        )
      }
    }
  }
}

/**
 * Non-blocking async variant of `assertPathContainedInVault` for background
 * coordinators that must not block Electron's main thread on NTFS syscalls.
 */
export async function assertPathContainedInVaultAsync(
  vaultPath: string,
  targetPath: string,
  contextDesc = 'path',
  canonicalVaultOverride?: string
): Promise<void> {
  let canonicalVault = canonicalVaultOverride
  if (!canonicalVault) {
    try {
      canonicalVault = await realpath(vaultPath)
    } catch {
      canonicalVault = resolve(vaultPath)
    }
  }

  const resolvedVault = resolve(vaultPath)
  const resolvedTarget = resolve(targetPath)
  const candidateTarget = isPathContainedInRoot(resolvedVault, resolvedTarget)
    ? resolve(canonicalVault, relative(resolvedVault, resolvedTarget))
    : resolvedTarget

  // 1. Textual / normalized containment verification
  if (!isPathContainedInRoot(canonicalVault, candidateTarget)) {
    throw new VaultOverlapError(
      `${contextDesc} "${targetPath}" resolves outside vault boundary "${canonicalVault}"`
    )
  }

  // 2. Walk path segments from canonicalVault to candidateTarget checking for symlinks/junctions
  const rel = relative(canonicalVault, candidateTarget)
  if (rel && rel !== '.' && !rel.startsWith('..')) {
    const parts = rel.split(sep)
    let current = canonicalVault
    for (const part of parts) {
      current = resolve(current, part)
      try {
        const st = await lstat(current)
        if (st.isSymbolicLink()) {
          throw new VaultOverlapError(
            `Symlink or junction redirection rejected inside vault for ${contextDesc}: "${current}"`
          )
        }

        // Verify realpath of existing directory/file doesn't redirect outside vault root
        const realCurrent = await realpath(current)
        if (!isPathContainedInRoot(canonicalVault, realCurrent)) {
          throw new VaultOverlapError(
            `Path redirection rejected inside vault: "${current}" resolves outside vault boundary`
          )
        }
      } catch (err) {
        if (err instanceof VaultOverlapError) throw err
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          continue
        }
        throw new VaultOverlapError(
          `Cannot verify containment for ${contextDesc} at "${current}": ${(err as Error).message}`
        )
      }
    }
  }
}
