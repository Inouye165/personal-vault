export const REQUIRED_LIVE_ACCEPTANCE_STEP_IDS: readonly string[]
export const STORAGE_CLASSIFICATIONS: readonly [
  'physical_usb',
  'live_google_drive',
  'local_fixed_disk_dry_run',
  'simulated_google_drive'
]

export interface LiveAcceptanceStepResult {
  id: string
  status: 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT RUN'
  detail?: string
}

export interface VerifierCheckSummary {
  exitCode: number | null
  jsonOk: boolean
  actualSchema: number | null
}

export interface LiveAcceptanceReport {
  destinationKind: 'local_fs' | 'google_drive'
  storageClassification?: string
  applicationCommitSha: string
  verificationToolingCommitSha: string
  steps: LiveAcceptanceStepResult[]
  oauth?: {
    status: string
    isSimulated: boolean
    accountMasked: string | null
  }
  initialVaultState?: {
    fileLocations: number
    uniquePayloads: number
    deduplicatedGroups: number
  }
  incrementalVaultState?: {
    fileLocations: number
    uniquePayloads: number
  }
  incrementalBackup?: {
    reusedChunkCount: number
    writtenChunkCount: number
    transferredBytes: number
  }
  initialRestoreVerify?: VerifierCheckSummary
  incrementalRestoreVerify?: VerifierCheckSummary
  initialRecheckRestoreVerify?: VerifierCheckSummary
  finalCatalogIntegrityVerify?: VerifierCheckSummary
  wrongKeyCheck?: {
    rejectedCheckKey: boolean
    rejectedRestore: boolean
    partialArtifactsPresent: boolean
  }
  interruptionRecovery?: {
    interruptedStatus: string
    priorSnapshotStillValid: boolean
    recoveryBackupCompleted: boolean
    recoverySnapshotVerified: boolean
  }
  restoredMediaAccess?: {
    photosReady: number
    videoPlayable: boolean
    documentsExtracted: number
    rendererErrors: number
  }
  sourceInvariance?: {
    totalVerified: number
    mismatches: number
  }
}

export interface EvaluateLiveAcceptanceOptions {
  expectedSchema?: number
  requireLiveTarget?: boolean
}

export function assertNotProductionPath(
  candidatePath: string,
  label?: string,
  env?: Record<string, string | undefined>
): string

export function assertSafeLocalDestinationPath(
  targetPath: string,
  env?: Record<string, string | undefined>
): string

export function assertNoSecretsInReportText(
  serializedText: string,
  forbiddenSecrets?: string[]
): void

export function evaluateLiveAcceptanceReport(
  report: LiveAcceptanceReport | null | undefined,
  optionsOrSchema?: number | EvaluateLiveAcceptanceOptions
): {
  ok: boolean
  qualifiesForLiveAcceptance: boolean
  failedSteps: string[]
  reasons: string[]
}
