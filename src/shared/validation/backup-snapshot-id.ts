import { z } from 'zod'

export const BACKUP_SNAPSHOT_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/

const WINDOWS_RESERVED_BACKUP_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

export function isValidBackupSnapshotId(snapshotId: string): boolean {
  if (!snapshotId || typeof snapshotId !== 'string') return false
  if (snapshotId === '.' || snapshotId === '..' || snapshotId.includes('..')) return false
  if (!BACKUP_SNAPSHOT_ID_PATTERN.test(snapshotId)) return false
  const baseName = snapshotId.split('.')[0]?.toLowerCase() ?? ''
  if (WINDOWS_RESERVED_BACKUP_NAMES.has(snapshotId.toLowerCase())) return false
  if (WINDOWS_RESERVED_BACKUP_NAMES.has(baseName)) return false
  return true
}

export const BackupSnapshotIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    isValidBackupSnapshotId,
    'Snapshot ID must use safe filename characters without path traversal or reserved device names'
  )
