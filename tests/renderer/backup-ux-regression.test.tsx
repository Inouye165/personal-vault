import { describe, expect, it } from 'vitest'
import {
  getOverviewStatusSummary,
  redactSecretFromText
} from '../../src/renderer/src/components/backup/backup-utils'
import type {
  BackupDestinationRecordDto,
  BackupDestinationStatusDto,
  BackupSummaryDto
} from '../../src/shared/validation/backup-ipc-schemas'

const baseDest: BackupDestinationRecordDto = {
  id: 'dest-1',
  name: 'Family USB Backup',
  kind: 'local_fs',
  targetPath: 'E:\\PersonalVaultBackup',
  maxBytesPerSecond: null,
  dailyBudgetBytes: null,
  encryptionMode: 'aes-256-gcm-v1',
  repositoryId: 'repo-1',
  isEnabled: true,
  lastVerifiedSnapshotId: null,
  lastVerifiedAtMs: null,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000
}

const baseStatus: BackupDestinationStatusDto = {
  destinationId: 'dest-1',
  name: 'Family USB Backup',
  kind: 'local_fs',
  targetPath: 'E:\\PersonalVaultBackup',
  encryptionMode: 'aes-256-gcm-v1',
  locationType: 'usb_drive',
  displayLabel: 'E:\\PersonalVaultBackup',
  folderName: 'PersonalVaultBackup',
  driveLetter: 'E:',
  driveLabel: 'FAMILY_USB',
  isConnected: true,
  freshnessStatus: 'up_to_date',
  lastVerifiedSnapshotId: null,
  lastVerifiedAtMs: null,
  latestJobId: null,
  latestJobStatus: null,
  latestJobErrorCode: null,
  latestJobErrorMessage: null,
  deviceMismatchReason: null
}

const baseSummary: BackupSummaryDto = {
  hasActiveVault: true,
  activeVaultName: 'Main Vault',
  activeVaultPath: 'D:\\safe-test\\vault',
  vaultFileCount: 10,
  vaultLogicalBytes: 5_000_000,
  catalogedFileCount: 10,
  excludedScannedOnlyCount: 0,
  catalogApproxBytes: 100_000,
  annotationsApproxBytes: 10_000,
  estimatedTotalBytes: 5_110_000,
  isCatalogOnly: false,
  photoCount: 8,
  videoCount: 1,
  documentCount: 1,
  unimportedPhotoCount: 0,
  unimportedVideoCount: 0,
  unimportedDocumentCount: 0
}

describe('Backup status truthfulness & secret redaction (B2.2)', () => {
  it('never claims a backup is verified when lastVerifiedAtMs is absent', () => {
    const out = getOverviewStatusSummary({
      activeJob: null,
      latestJob: null,
      selectedDest: { ...baseDest, lastVerifiedAtMs: null },
      selectedStatus: baseStatus,
      googleDriveAuth: null,
      summary: baseSummary,
      isSimulatedDrive: false
    })
    expect(out.tone).toBe('neutral')
    expect(out.headline).toMatch(/not yet verified/i)
    expect(out.headline).not.toMatch(/you're all set/i)
    expect(out.detail).not.toMatch(/latest verified backup/i)
  })

  it('shows reassuring verified message only when lastVerifiedAtMs is actually set', () => {
    const out = getOverviewStatusSummary({
      activeJob: null,
      latestJob: null,
      selectedDest: { ...baseDest, lastVerifiedAtMs: 1_700_000_500_000 },
      selectedStatus: baseStatus,
      googleDriveAuth: null,
      summary: baseSummary,
      isSimulatedDrive: false
    })
    expect(out.tone).toBe('success')
    expect(out.headline).toMatch(/you're all set.*verified/i)
    expect(out.detail).toMatch(/last verified/i)
  })

  it('uses plain language for catalog-only backups', () => {
    const out = getOverviewStatusSummary({
      activeJob: null,
      latestJob: null,
      selectedDest: baseDest,
      selectedStatus: baseStatus,
      googleDriveAuth: null,
      summary: { ...baseSummary, vaultFileCount: 0, isCatalogOnly: true },
      isSimulatedDrive: false
    })
    expect(out.tone).toBe('warning')
    expect(out.detail).not.toMatch(/\bcatalog\b/i)
  })

  it('redacts recovery secrets case-insensitively while preserving ordinary text', () => {
    const secret = 'PVK-ABCD-1234-EFGH-5678'
    expect(redactSecretFromText(`Error with key ${secret}`, secret)).toBe(
      'Error with key [redacted recovery key]'
    )
    expect(redactSecretFromText(`Error with key ${secret.toLowerCase()}`, secret)).toBe(
      'Error with key [redacted recovery key]'
    )
    expect(redactSecretFromText('Network unavailable', secret)).toBe('Network unavailable')
  })
})
