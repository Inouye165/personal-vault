export interface OperationCounter {
  attempted: number
  succeeded: number
  failed: number
  cancelled: number
  skipped: number
  incomplete: number
}

export interface OperationMatrix {
  scans: OperationCounter
  vaultImports: OperationCounter
  photoSemanticIndex: OperationCounter
  docExtraction: OperationCounter
  docOcr: OperationCounter
  docSemanticIndex: OperationCounter
  peopleRecognition: OperationCounter
  videoProcessing: OperationCounter
  videoPlaybackAndSeek: OperationCounter
  photoOpenDecode: OperationCounter
  galleryScroll: OperationCounter
  docPreviewOpen: OperationCounter
  sectionNavigation: OperationCounter
  unifiedSearch: OperationCounter
  encryptedBackup: OperationCounter
  backupVerify: OperationCounter
  isolatedRestore: OperationCounter
  cancellationAndRecovery: OperationCounter
  appRestart: OperationCounter
  [key: string]: OperationCounter
}

export const PRESET_REQUIREMENTS: Record<string, unknown>
export function createEmptyOperationCounter(): OperationCounter
export function createOperationMatrix(): OperationMatrix
export function evaluateSustainedStressAcceptance(input: Record<string, unknown>): {
  resultClassification: 'PASS' | 'FAIL' | 'INCOMPLETE' | 'BLOCKED_EXTERNAL_DEPENDENCY'
  qualifiesForFullAcceptance: boolean
  qualifiesForEightHourEndurance: boolean
  preset: string
  failureReasons: string[]
  blockedReasons: string[]
  incompleteReasons: string[]
}
