/**
 * Personal Vault — Backup Location Labeling & Drive Type Detection
 *
 * Classifies saved backup destinations (Google Drive, removable USB drive,
 * Windows file server / UNC share, or local PC folder) and computes friendly
 * display names including the drive letter and volume label when available.
 */

import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { BackupDestinationRecord } from '../catalog/backup-repository'

export type BackupLocationType =
  'google_drive' | 'usb_drive' | 'file_server' | 'local_folder' | 'unknown'

export type BackupFreshnessStatus =
  'up_to_date' | 'changes_to_back_up' | 'never_backed_up' | 'disconnected' | 'unknown'

export interface DriveVolumeInfo {
  readonly driveLetter: string
  readonly driveType: 'Removable' | 'Fixed' | 'Network' | 'Unknown'
  readonly volumeLabel: string | null
  readonly isReady: boolean
}

export interface DescribedBackupLocation {
  readonly locationType: BackupLocationType
  readonly displayLabel: string
  readonly folderName: string
  readonly driveLetter: string | null
  readonly driveLabel: string | null
  readonly isConnected: boolean
}

const DRIVE_CACHE_TTL_MS = 5000
let cachedDriveInfos: { readonly atMs: number; readonly map: Map<string, DriveVolumeInfo> } | null =
  null

function normalizeDriveType(raw: unknown): DriveVolumeInfo['driveType'] {
  if (raw === 'Removable' || raw === 'Fixed' || raw === 'Network') {
    return raw
  }
  return 'Unknown'
}

export function detectWindowsDriveInfos(forceRefresh = false): Map<string, DriveVolumeInfo> {
  if (process.platform !== 'win32') {
    return new Map()
  }
  const now = Date.now()
  if (!forceRefresh && cachedDriveInfos && now - cachedDriveInfos.atMs < DRIVE_CACHE_TTL_MS) {
    return cachedDriveInfos.map
  }

  const map = new Map<string, DriveVolumeInfo>()
  try {
    const psScript =
      '[System.IO.DriveInfo]::GetDrives() | ForEach-Object { ' +
      '[PSCustomObject]@{ Name=$_.Name; DriveType=$_.DriveType.ToString(); ' +
      'VolumeLabel=if ($_.IsReady) { $_.VolumeLabel } else { $null }; ' +
      'IsReady=[bool]$_.IsReady } } | ConvertTo-Json -Compress'
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        timeout: 2500,
        windowsHide: true,
        encoding: 'utf8'
      }
    ).trim()
    if (stdout) {
      const parsed: unknown = JSON.parse(stdout)
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const rawName = typeof rec.Name === 'string' ? rec.Name.trim() : ''
        const letterMatch = /^([A-Za-z]:)/.exec(rawName)
        if (!letterMatch) continue
        const driveLetter = letterMatch[1]!.toUpperCase()
        const rawLabel =
          typeof rec.VolumeLabel === 'string' && rec.VolumeLabel.trim().length > 0
            ? rec.VolumeLabel.trim()
            : null
        map.set(driveLetter, {
          driveLetter,
          driveType: normalizeDriveType(rec.DriveType),
          volumeLabel: rawLabel,
          isReady: Boolean(rec.IsReady)
        })
      }
    }
  } catch {
    // Safe fallback to unknown drive map on restricted/non-Windows environments
  }

  cachedDriveInfos = { atMs: now, map }
  return map
}

function defaultCheckPathAccessible(dest: BackupDestinationRecord): boolean {
  const targetPath = dest.targetPath?.trim()
  if (!targetPath) return false
  if (existsSync(targetPath)) {
    try {
      accessSync(targetPath, constants.R_OK | constants.W_OK)
      return true
    } catch {
      return false
    }
  }
  if (dest.repositoryId !== null) {
    return false
  }
  return existsSync(dirname(targetPath))
}

function extractFolderName(targetPath: string): string {
  const cleaned = targetPath.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  // Drive root such as "E:" or "E:\"
  if (/^[A-Za-z]:$/.test(cleaned)) {
    return ''
  }
  // UNC root such as "\\server\share" -> return "share"
  if (cleaned.startsWith('\\\\')) {
    const parts = cleaned.slice(2).split('\\').filter(Boolean)
    return parts.length > 0 ? parts[parts.length - 1]! : ''
  }
  return basename(cleaned)
}

export function describeBackupDestinationLocation(
  dest: BackupDestinationRecord,
  options?: {
    readonly detectDriveInfo?: (targetPath: string) => DriveVolumeInfo | null
    readonly isConnected?: boolean
    readonly checkPathAccessible?: (dest: BackupDestinationRecord) => boolean
  }
): DescribedBackupLocation {
  if (dest.kind === 'google_drive') {
    const folderName = dest.name.trim() || 'Personal Vault Backup'
    return {
      locationType: 'google_drive',
      displayLabel: `Google Drive · ${folderName}`,
      folderName,
      driveLetter: null,
      driveLabel: null,
      isConnected: options?.isConnected ?? true
    }
  }

  const targetPath = (dest.targetPath ?? '').trim()
  const folderName = extractFolderName(targetPath)
  const fallbackLabel = targetPath ? `${dest.name} (${targetPath})` : dest.name
  const pathAccessible =
    options?.isConnected ??
    (options?.checkPathAccessible
      ? options.checkPathAccessible(dest)
      : defaultCheckPathAccessible(dest))

  if (!targetPath) {
    return {
      locationType: 'unknown',
      displayLabel: fallbackLabel,
      folderName: dest.name,
      driveLetter: null,
      driveLabel: null,
      isConnected: false
    }
  }

  // UNC network file server path (e.g. \\NAS\Photo Backups)
  if (targetPath.startsWith('\\\\') || targetPath.startsWith('//')) {
    const displayLabel = folderName ? `File server · ${folderName}` : fallbackLabel
    return {
      locationType: 'file_server',
      displayLabel,
      folderName: folderName || dest.name,
      driveLetter: null,
      driveLabel: null,
      isConnected: pathAccessible
    }
  }

  const driveMatch = /^([A-Za-z]:)/.exec(targetPath)
  if (driveMatch) {
    const driveLetter = driveMatch[1]!.toUpperCase()
    const driveInfo = options?.detectDriveInfo
      ? options.detectDriveInfo(targetPath)
      : (detectWindowsDriveInfos().get(driveLetter) ?? null)

    if (!driveInfo || driveInfo.driveType === 'Unknown') {
      return {
        locationType: 'unknown',
        displayLabel: fallbackLabel,
        folderName: folderName || dest.name,
        driveLetter,
        driveLabel: null,
        isConnected: pathAccessible
      }
    }

    const driveLabel = driveInfo.volumeLabel
    const driveTag = driveLabel ? `${driveLetter} ${driveLabel}` : driveLetter
    const isConnected = driveInfo.isReady && pathAccessible

    if (driveInfo.driveType === 'Removable') {
      const displayLabel = folderName
        ? `USB drive (${driveTag}) · ${folderName}`
        : `USB drive (${driveTag})`
      return {
        locationType: 'usb_drive',
        displayLabel,
        folderName: folderName || driveTag,
        driveLetter,
        driveLabel,
        isConnected
      }
    }

    if (driveInfo.driveType === 'Network') {
      const displayLabel = folderName ? `File server · ${folderName}` : fallbackLabel
      return {
        locationType: 'file_server',
        displayLabel,
        folderName: folderName || driveTag,
        driveLetter,
        driveLabel,
        isConnected
      }
    }

    // Fixed local PC drive
    const displayLabel = folderName
      ? `Folder (${driveTag}) · ${folderName}`
      : `Folder (${driveTag})`
    return {
      locationType: 'local_folder',
      displayLabel,
      folderName: folderName || driveTag,
      driveLetter,
      driveLabel,
      isConnected
    }
  }

  return {
    locationType: 'unknown',
    displayLabel: fallbackLabel,
    folderName: folderName || dest.name,
    driveLetter: null,
    driveLabel: null,
    isConnected: pathAccessible
  }
}
