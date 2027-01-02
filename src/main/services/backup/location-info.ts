/**
 * Personal Vault — Backup Location Labeling & Drive Type Detection
 *
 * Classifies saved backup destinations (Google Drive, removable USB drive,
 * Windows file server / UNC share, or local PC folder) and computes friendly
 * display names including the drive letter and volume label when available.
 */

import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { BackupDestinationRecord } from '../catalog/backup-repository'

const execFileAsync = promisify(execFile)

export type BackupLocationType =
  'google_drive' | 'usb_drive' | 'file_server' | 'local_folder' | 'unknown'

export type BackupFreshnessStatus =
  'up_to_date' | 'changes_to_back_up' | 'never_backed_up' | 'disconnected' | 'unknown'

export interface DriveVolumeInfo {
  readonly driveLetter: string
  readonly driveType: 'Removable' | 'Fixed' | 'Network' | 'Unknown'
  readonly isUsbBus?: boolean
  readonly volumeLabel: string | null
  readonly isReady: boolean
  readonly availableBytes?: number | null
  readonly totalBytes?: number | null
  readonly diskModel?: string | null
  readonly volumeSerial?: string | null
}

export interface AttachedUsbDriveInfo {
  readonly driveLetter: string
  readonly volumeLabel: string | null
  readonly friendlyName: string
  readonly busType: 'Removable' | 'USB' | 'Unknown'
  readonly availableBytes: number | null
  readonly totalBytes: number | null
  readonly volumeSerial: string | null
  readonly suggestedFolderPath: string
  readonly suggestedFolderExists: boolean
}

export interface UsbDeviceBindingRecord {
  readonly driveLetter: string
  readonly volumeSerial: string
  readonly volumeLabel: string | null
  readonly updatedAtMs: number
}

export interface DescribedBackupLocation {
  readonly locationType: BackupLocationType
  readonly displayLabel: string
  readonly folderName: string
  readonly driveLetter: string | null
  readonly driveLabel: string | null
  readonly isConnected: boolean
}

const DRIVE_CACHE_TTL_MS = 5_000
let cachedDriveInfos: { readonly atMs: number; readonly map: Map<string, DriveVolumeInfo> } | null =
  null
let inflightDriveProbe: {
  readonly forced: boolean
  readonly promise: Promise<Map<string, DriveVolumeInfo>>
} | null = null

export function clearDriveInfoCacheForTests(): void {
  cachedDriveInfos = null
  inflightDriveProbe = null
}

function normalizeDriveType(raw: unknown): DriveVolumeInfo['driveType'] {
  if (raw === 'Removable' || raw === 'Fixed' || raw === 'Network') {
    return raw
  }
  return 'Unknown'
}

const DRIVE_PROBE_POWERSHELL_SCRIPT =
  '$cimOk = $true; $usbSerial = @{}; ' +
  "try { Get-CimInstance Win32_DiskDrive -ErrorAction Stop | Where-Object { $_.InterfaceType -eq 'USB' } | ForEach-Object { " +
  '$d = $_; Get-CimAssociatedInstance -InputObject $d -ResultClassName Win32_DiskPartition -ErrorAction Stop | ForEach-Object { ' +
  'Get-CimAssociatedInstance -InputObject $_ -ResultClassName Win32_LogicalDisk -ErrorAction Stop | ForEach-Object { ' +
  'if ($_.DeviceID) { $usbSerial[$_.DeviceID.ToUpper()] = $d.Model } } } } } catch { $cimOk = $false }; ' +
  '$ld = @{}; ' +
  'try { Get-CimInstance Win32_LogicalDisk -ErrorAction Stop | ForEach-Object { if ($_.DeviceID) { $ld[$_.DeviceID.ToUpper()] = $_.VolumeSerialNumber } } } catch { $cimOk = $false }; ' +
  '$drives = @([System.IO.DriveInfo]::GetDrives() | ForEach-Object { ' +
  '$dl = $_.Name.Substring(0,2).ToUpper(); ' +
  '[PSCustomObject]@{ Name=$_.Name; DriveType=$_.DriveType.ToString(); ' +
  'IsReady=[bool]$_.IsReady; ' +
  'VolumeLabel=if ($_.IsReady) { $_.VolumeLabel } else { $null }; ' +
  'AvailableBytes=if ($_.IsReady) { [int64]$_.AvailableFreeSpace } else { $null }; ' +
  'TotalBytes=if ($_.IsReady) { [int64]$_.TotalSize } else { $null }; ' +
  'IsUsbBus=[bool]($usbSerial.ContainsKey($dl)); ' +
  'DiskModel=$usbSerial[$dl]; ' +
  'VolumeSerial=$ld[$dl] } }); ' +
  '[PSCustomObject]@{ cimOk=$cimOk; drives=$drives } | ConvertTo-Json -Depth 4 -Compress'

function parseWindowsDriveProbeOutput(stdout: string): {
  readonly cimOk: boolean
  readonly map: Map<string, DriveVolumeInfo>
} {
  const map = new Map<string, DriveVolumeInfo>()
  const trimmed = stdout.trim()
  if (!trimmed) return { cimOk: false, map }
  const parsed: unknown = JSON.parse(trimmed)
  let cimOk = true
  let items: unknown[]
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'drives' in parsed) {
    const obj = parsed as { cimOk?: unknown; drives?: unknown }
    cimOk = obj.cimOk !== false
    items = Array.isArray(obj.drives) ? obj.drives : obj.drives ? [obj.drives] : []
  } else {
    items = Array.isArray(parsed) ? parsed : [parsed]
  }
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
    const rawModel =
      typeof rec.DiskModel === 'string' && rec.DiskModel.trim().length > 0
        ? rec.DiskModel.trim()
        : null
    const rawSerial =
      typeof rec.VolumeSerial === 'string' && rec.VolumeSerial.trim().length > 0
        ? rec.VolumeSerial.trim().toUpperCase()
        : null
    map.set(driveLetter, {
      driveLetter,
      driveType: normalizeDriveType(rec.DriveType),
      isUsbBus: Boolean(rec.IsUsbBus),
      volumeLabel: rawLabel,
      isReady: Boolean(rec.IsReady),
      availableBytes:
        typeof rec.AvailableBytes === 'number' && Number.isFinite(rec.AvailableBytes)
          ? Math.max(0, Math.floor(rec.AvailableBytes))
          : null,
      totalBytes:
        typeof rec.TotalBytes === 'number' && Number.isFinite(rec.TotalBytes)
          ? Math.max(0, Math.floor(rec.TotalBytes))
          : null,
      diskModel: rawModel,
      volumeSerial: rawSerial
    })
  }
  return { cimOk, map }
}

/**
 * Non-blocking read of cached Windows drive classification metadata.
 * Triggers a background single-flight refresh when missing or stale so callers
 * NEVER stall Electron's main event loop with synchronous PowerShell/WMI calls.
 * Live folder reachability is still checked directly via `existsSync`/`accessSync`.
 */
export function detectWindowsDriveInfos(forceRefresh = false): Map<string, DriveVolumeInfo> {
  if (process.platform !== 'win32') {
    return new Map()
  }
  const now = Date.now()
  if (forceRefresh || !cachedDriveInfos || now - cachedDriveInfos.atMs >= DRIVE_CACHE_TTL_MS) {
    void detectWindowsDriveInfosAsync(forceRefresh).catch(() => {})
  }
  return cachedDriveInfos?.map ?? new Map()
}

export async function detectWindowsDriveInfosAsync(
  forceRefresh = false
): Promise<Map<string, DriveVolumeInfo>> {
  if (process.platform !== 'win32') {
    return new Map()
  }
  const now = Date.now()
  if (!forceRefresh && cachedDriveInfos && now - cachedDriveInfos.atMs < DRIVE_CACHE_TTL_MS) {
    return cachedDriveInfos.map
  }
  if (inflightDriveProbe) {
    if (!forceRefresh || inflightDriveProbe.forced) {
      return inflightDriveProbe.promise
    }
    // Caller demanded a fresh probe while a non-forced probe was already running:
    // await it, then perform a fresh probe so USB drive swaps are never missed.
    await inflightDriveProbe.promise.catch(() => {})
  }

  const probePromise = (async (): Promise<Map<string, DriveVolumeInfo>> => {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', DRIVE_PROBE_POWERSHELL_SCRIPT],
        {
          timeout: 5000,
          windowsHide: true,
          encoding: 'utf8'
        }
      )
      const { cimOk, map } = parseWindowsDriveProbeOutput(stdout)
      if (cimOk && map.size > 0) {
        cachedDriveInfos = { atMs: Date.now(), map }
        return map
      }
      // On partial CIM failure, preserve prior cached serial/USB entries rather than
      // caching null serials as fresh.
      if (cachedDriveInfos) {
        const merged = new Map(map)
        for (const [k, prev] of cachedDriveInfos.map.entries()) {
          const next = merged.get(k)
          if (next && (!next.volumeSerial || !next.isUsbBus) && prev.volumeSerial) {
            merged.set(k, {
              ...next,
              volumeSerial: next.volumeSerial ?? prev.volumeSerial,
              isUsbBus: next.isUsbBus || prev.isUsbBus,
              diskModel: next.diskModel ?? prev.diskModel
            })
          }
        }
        return merged
      }
      return map
    } catch {
      // Do NOT refresh cachedDriveInfos.atMs on transient WMI timeout/error.
      return cachedDriveInfos?.map ?? new Map()
    }
  })()

  inflightDriveProbe = { forced: forceRefresh, promise: probePromise }
  try {
    return await probePromise
  } finally {
    if (inflightDriveProbe?.promise === probePromise) {
      inflightDriveProbe = null
    }
  }
}

export function formatAttachedUsbDrivesFromMap(
  driveMap: ReadonlyMap<string, DriveVolumeInfo>,
  checkFolderExists: (path: string) => boolean = existsSync
): AttachedUsbDriveInfo[] {
  const drives: AttachedUsbDriveInfo[] = []
  for (const info of driveMap.values()) {
    if (!info.isReady) continue
    if (info.driveType !== 'Removable' && !info.isUsbBus) continue
    const driveLetter = info.driveLetter.toUpperCase()
    const cleanModel = info.diskModel?.replace(/\s+USB Device$/i, '').trim() || null
    const friendlyName = info.volumeLabel
      ? `${info.volumeLabel} (${driveLetter})`
      : cleanModel
        ? `${cleanModel} (${driveLetter})`
        : `USB drive (${driveLetter})`
    const suggestedFolderPath = `${driveLetter}\\Personal Vault Backup`
    drives.push({
      driveLetter,
      volumeLabel: info.volumeLabel,
      friendlyName,
      busType: info.driveType === 'Removable' ? 'Removable' : info.isUsbBus ? 'USB' : 'Unknown',
      availableBytes: info.availableBytes ?? null,
      totalBytes: info.totalBytes ?? null,
      volumeSerial: info.volumeSerial ?? null,
      suggestedFolderPath,
      suggestedFolderExists: checkFolderExists(suggestedFolderPath)
    })
  }
  drives.sort((a, b) => a.driveLetter.localeCompare(b.driveLetter))
  return drives
}

export async function detectAttachedUsbDrives(
  forceRefresh = false
): Promise<AttachedUsbDriveInfo[]> {
  const driveMap = await detectWindowsDriveInfosAsync(forceRefresh)
  return formatAttachedUsbDrivesFromMap(driveMap)
}

export function formatRecoveredLibraryLabel(backupDateMs?: number | null): string {
  if (!backupDateMs || !Number.isFinite(backupDateMs) || backupDateMs <= 0) {
    return 'Recovered library'
  }
  const shortDate = new Date(backupDateMs).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric'
  })
  return `Recovered library · ${shortDate} backup`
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

    if (driveInfo.driveType === 'Removable' || driveInfo.isUsbBus) {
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

const USB_BINDINGS_FILE = 'usb-device-bindings.json'

export function readUsbDeviceBindings(
  userDataDir?: string
): Record<string, UsbDeviceBindingRecord> {
  if (!userDataDir) return {}
  const filePath = join(userDataDir, USB_BINDINGS_FILE)
  if (!existsSync(filePath)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, UsbDeviceBindingRecord> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue
      const rec = v as Record<string, unknown>
      if (typeof rec.driveLetter === 'string' && typeof rec.volumeSerial === 'string') {
        out[k] = {
          driveLetter: rec.driveLetter.toUpperCase(),
          volumeSerial: rec.volumeSerial.toUpperCase(),
          volumeLabel: typeof rec.volumeLabel === 'string' ? rec.volumeLabel : null,
          updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now()
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export function saveUsbDeviceBinding(
  userDataDir: string | undefined,
  destinationId: string,
  binding: UsbDeviceBindingRecord
): void {
  if (!userDataDir || !existsSync(userDataDir)) return
  try {
    const existing = readUsbDeviceBindings(userDataDir)
    existing[destinationId] = binding
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(join(userDataDir, USB_BINDINGS_FILE), JSON.stringify(existing, null, 2), 'utf8')
  } catch {
    // Best effort persistence
  }
}

export function checkUsbDeviceMismatchReason(
  dest: BackupDestinationRecord,
  options: {
    readonly userDataDir?: string
    readonly detectDriveInfo?: (targetPath: string) => DriveVolumeInfo | null
  } = {}
): string | null {
  if (dest.kind !== 'local_fs' || !dest.targetPath) return null
  const driveMatch = /^([A-Za-z]:)/.exec(dest.targetPath.trim())
  const driveLetter = driveMatch ? driveMatch[1]!.toUpperCase() : null
  const driveInfo = driveLetter
    ? options.detectDriveInfo
      ? options.detectDriveInfo(dest.targetPath)
      : (detectWindowsDriveInfos().get(driveLetter) ?? null)
    : null

  // 1. Check recorded volume serial binding for this destination
  const bindings = readUsbDeviceBindings(options.userDataDir)
  const bound = bindings[dest.id]
  if (bound && driveLetter && bound.driveLetter === driveLetter && driveInfo?.isReady) {
    const currentSerial = driveInfo.volumeSerial?.trim().toUpperCase() || null
    if (currentSerial && currentSerial !== bound.volumeSerial.toUpperCase()) {
      const boundDesc = bound.volumeLabel
        ? `original USB drive (${bound.volumeLabel})`
        : 'original USB drive'
      return `A different USB drive is currently plugged into ${driveLetter}. Plug in your ${boundDesc} or choose another location.`
    }
  }

  // 2. Check repository identity on disk if destination already has a repositoryId
  if (dest.repositoryId && existsSync(dest.targetPath)) {
    const repoIdentityPath = join(dest.targetPath, 'repository.json')
    if (existsSync(repoIdentityPath)) {
      try {
        const parsed = JSON.parse(readFileSync(repoIdentityPath, 'utf8')) as {
          repositoryId?: unknown
        }
        if (
          typeof parsed.repositoryId === 'string' &&
          parsed.repositoryId.trim() &&
          parsed.repositoryId !== dest.repositoryId
        ) {
          return `The folder at ${dest.targetPath} contains backups from a different Personal Vault library. Reconnect your original drive or choose a different folder.`
        }
      } catch {
        // Ignore parse failures here; restore/verify will validate repository.json directly
      }
    }
  }

  return null
}
