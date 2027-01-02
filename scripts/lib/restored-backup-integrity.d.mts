export interface VerifyRestoredBackupOptions {
  restoredProfileDir: string
  restoredVaultDir: string
  manifestPath: string
  sourcesRoot: string
  snapshotStage?: 'initial' | 'incremental' | string
  expectedSchema?: number
}

export interface VerifyRestoredBackupResult {
  ok: boolean
  nodeVersion: string
  snapshotStage: string
  expectedSchema: number
  actualSchema: number | null
  integrity: string | null
  foreignKeyViolations: number
  expectedFileCount: number
  actualFileLocationCount: number
  expectedUniqueCopyCount: number
  actualVaultCopyCount: number
  deduplicatedGroups: number
  missingPayloads: number
  corruptedPayloads: number
  unexpectedPayloads: number
  sourceMismatches: number
  manifestErrors: number
  errors: string[]
  warnings: string[]
}

export function verifyRestoredBackupIntegrity(
  options: VerifyRestoredBackupOptions
): VerifyRestoredBackupResult

export function resolveVerifierPaths(paths: {
  restoredProfileDir: string
  restoredVaultDir: string
  manifestPath: string
  sourcesRoot: string
}): {
  restoredProfileDir: string
  restoredVaultDir: string
  manifestPath: string
  sourcesRoot: string
}
