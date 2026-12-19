import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isSameOrDescendantPath } from '../catalog/path-normalization'

const MAX_RECOVERY_KEY_FILE_BYTES = 8192

function readSmallTextFile(filePath: string): string | null {
  let file: number | undefined
  try {
    file = openSync(filePath, 'r')
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RECOVERY_KEY_FILE_BYTES) return null
    const buffer = Buffer.alloc(stat.size)
    const bytesRead = readSync(file, buffer, 0, buffer.length, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } catch {
    return null
  } finally {
    if (file !== undefined) closeSync(file)
  }
}

function isRecoveryKeyExport(filePath: string): boolean {
  const text = readSmallTextFile(filePath)
  if (!text) return false
  return (
    /^Personal Vault [-\u2013\u2014] Backup Recovery Key\r?$/m.test(text) &&
    /^Recovery key:\s+\S+/m.test(text)
  )
}

function isRecoveryKeyExportFileName(filePath: string): boolean {
  return /^personal-vault-recovery-key(?:-[a-z0-9]+|\s*\(\d+\))?\.txt$/i.test(basename(filePath))
}

function hasPartialRecoveryKeyMarker(filePath: string): boolean {
  const text = readSmallTextFile(filePath)
  if (!text) return false
  return (
    /Personal Vault\s*[-\u2013\u2014]\s*Backup Recovery Key/i.test(text) ||
    /^Recovery key:\s*\S+/im.test(text) ||
    /\bPVK-[A-HJ-NP-Z2-9]{4,}/i.test(text)
  )
}

export interface BackupRecoveryKeyFile {
  readonly fileName: string
  readonly filePath: string
  readonly fileLocationId?: string
  readonly sha256?: string
  readonly isInVault: boolean
}

export function findBackupRecoveryKeyFiles(
  db: DatabaseSync,
  vault?: { vault_id: string; vault_path: string }
): BackupRecoveryKeyFile[] {
  const copiedKeys = new Map<string, string>()
  if (vault) {
    const copies = db
      .prepare(
        `SELECT lower(sha256) AS sha256, relative_path FROM vault_copies
         WHERE vault_id = ? AND byte_size BETWEEN 1 AND ? AND lower(relative_path) LIKE '%.txt'`
      )
      .all(vault.vault_id, MAX_RECOVERY_KEY_FILE_BYTES) as Array<{
      sha256: string
      relative_path: string
    }>
    for (const copy of copies) {
      const filePath = join(vault.vault_path, copy.relative_path)
      if (
        isSameOrDescendantPath(vault.vault_path, filePath) &&
        (isRecoveryKeyExport(filePath) ||
          (isRecoveryKeyExportFileName(filePath) &&
            (!existsSync(filePath) || hasPartialRecoveryKeyMarker(filePath))))
      ) {
        copiedKeys.set(copy.sha256, filePath)
      }
    }
  }

  const locations = db
    .prepare(
      `SELECT fl.id AS id, fl.original_path AS path, lower(h.sha256) AS sha256
       FROM file_locations fl
       JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
       LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id
         AND h.is_active = 1 AND h.observed_byte_size = d.byte_size
       WHERE lower(fl.extension) = '.txt' AND d.byte_size BETWEEN 1 AND ?`
    )
    .all(MAX_RECOVERY_KEY_FILE_BYTES) as Array<{ id: number; path: string; sha256: string | null }>

  const representedCopies = new Set<string>()
  const results: BackupRecoveryKeyFile[] = []
  for (const location of locations) {
    const copyPath = location.sha256 ? copiedKeys.get(location.sha256) : undefined
    const matchesScannedKeyFile =
      isRecoveryKeyExport(location.path) ||
      (isRecoveryKeyExportFileName(location.path) &&
        (!existsSync(location.path) || hasPartialRecoveryKeyMarker(location.path)))
    if (!copyPath && !matchesScannedKeyFile) continue
    if (copyPath && location.sha256) representedCopies.add(location.sha256)
    results.push({
      fileName: basename(location.path),
      filePath: copyPath ?? location.path,
      fileLocationId: String(location.id),
      ...(copyPath && location.sha256 ? { sha256: location.sha256 } : {}),
      isInVault: Boolean(copyPath)
    })
  }
  for (const [sha256, path] of copiedKeys) {
    if (representedCopies.has(sha256)) continue
    results.push({ fileName: basename(path), filePath: path, sha256, isInVault: true })
  }
  return results
}
