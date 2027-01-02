/**
 * Personal Vault — Sustained Stress Acceptance Criteria Evaluator (Batch 5B)
 *
 * Separates short smoke/rehearsal checks from full acceptance campaigns and
 * prevents incomplete, skipped, short, error-bearing, or unverified runs from
 * ever falsely reporting PASS.
 *
 * Explicit classifications:
 *   - PASS
 *   - FAIL
 *   - INCOMPLETE
 *   - BLOCKED_EXTERNAL_DEPENDENCY
 *
 * `qualifiesForFullAcceptance` is true ONLY when `preset === 'full-acceptance'`
 * AND `classification === 'PASS'`.
 */

export const PRESET_REQUIREMENTS = {
  smoke: {
    name: 'smoke',
    minActiveMinutes: 1,
    minIdleMinutes: 0.25,
    minTelemetryActiveSamples: 2,
    minTelemetryIdleSamples: 1,
    minTelemetrySuccessRatio: 0.8,
    minOriginalsVerified: 20,
    minCatalogRows: {
      photoSemanticEmbeddings: 5,
      documentOcrResults: 1,
      documentSemanticEmbeddings: 5,
      identityObservations: 2,
      identityEmbeddings: 2,
      videoKeyframes: 2,
      videoIdentityCompleted: 1,
      vaultCopies: 10
    },
    minOperations: {
      scans: 1,
      vaultImports: 1,
      photoSemanticIndex: 1,
      docExtraction: 1,
      docOcr: 1,
      docSemanticIndex: 1,
      peopleRecognition: 1,
      videoProcessing: 1,
      videoPlaybackAndSeek: 1,
      photoOpenDecode: 2,
      galleryScroll: 2,
      docPreviewOpen: 2,
      sectionNavigation: 6,
      unifiedSearch: 4,
      semanticSearchesWithResults: 2,
      encryptedBackup: 1,
      backupVerify: 1,
      isolatedRestore: 1,
      cancellationAndRecovery: 1,
      appRestart: 1
    },
    minFfmpegSpawns: 1,
    minPeakLiveWorkers: 1
  },
  rehearsal: {
    name: 'rehearsal',
    minActiveMinutes: 5,
    minIdleMinutes: 1.5,
    minTelemetryActiveSamples: 8,
    minTelemetryIdleSamples: 3,
    minTelemetrySuccessRatio: 0.9,
    minOriginalsVerified: 100,
    minCatalogRows: {
      photoSemanticEmbeddings: 20,
      documentOcrResults: 2,
      documentSemanticEmbeddings: 10,
      identityObservations: 4,
      identityEmbeddings: 4,
      videoKeyframes: 4,
      videoIdentityCompleted: 2,
      vaultCopies: 50
    },
    minOperations: {
      scans: 2,
      vaultImports: 2,
      photoSemanticIndex: 1,
      docExtraction: 1,
      docOcr: 1,
      docSemanticIndex: 1,
      peopleRecognition: 1,
      videoProcessing: 1,
      videoPlaybackAndSeek: 3,
      photoOpenDecode: 8,
      galleryScroll: 8,
      docPreviewOpen: 5,
      sectionNavigation: 12,
      unifiedSearch: 12,
      semanticSearchesWithResults: 8,
      encryptedBackup: 2,
      backupVerify: 2,
      isolatedRestore: 1,
      cancellationAndRecovery: 1,
      appRestart: 1
    },
    minFfmpegSpawns: 2,
    minPeakLiveWorkers: 1
  },
  'full-acceptance': {
    name: 'full-acceptance',
    minActiveMinutes: 120,
    minIdleMinutes: 10,
    minTelemetryActiveSamples: 100,
    minTelemetryIdleSamples: 8,
    minTelemetrySuccessRatio: 0.9,
    minOriginalsVerified: 1000,
    minCatalogRows: {
      photoSemanticEmbeddings: 200,
      documentOcrResults: 15,
      documentSemanticEmbeddings: 50,
      identityObservations: 10,
      identityEmbeddings: 10,
      videoKeyframes: 12,
      videoIdentityCompleted: 4,
      vaultCopies: 500
    },
    minOperations: {
      scans: 5,
      vaultImports: 5,
      photoSemanticIndex: 1,
      docExtraction: 1,
      docOcr: 1,
      docSemanticIndex: 1,
      peopleRecognition: 1,
      videoProcessing: 1,
      videoPlaybackAndSeek: 25,
      photoOpenDecode: 100,
      galleryScroll: 100,
      docPreviewOpen: 50,
      sectionNavigation: 200,
      unifiedSearch: 200,
      semanticSearchesWithResults: 150,
      encryptedBackup: 20,
      backupVerify: 20,
      isolatedRestore: 10,
      cancellationAndRecovery: 10,
      appRestart: 4
    },
    minFfmpegSpawns: 4,
    minPeakLiveWorkers: 1
  },
  'endurance-8h': {
    name: 'endurance-8h',
    minActiveMinutes: 480,
    minIdleMinutes: 30,
    minTelemetryActiveSamples: 400,
    minTelemetryIdleSamples: 25,
    minTelemetrySuccessRatio: 0.9,
    minOriginalsVerified: 1000,
    minCatalogRows: {
      photoSemanticEmbeddings: 200,
      documentOcrResults: 15,
      documentSemanticEmbeddings: 50,
      identityObservations: 10,
      identityEmbeddings: 10,
      videoKeyframes: 12,
      videoIdentityCompleted: 4,
      vaultCopies: 500
    },
    minOperations: {
      scans: 20,
      vaultImports: 20,
      photoSemanticIndex: 1,
      docExtraction: 1,
      docOcr: 1,
      docSemanticIndex: 1,
      peopleRecognition: 1,
      videoProcessing: 1,
      videoPlaybackAndSeek: 100,
      photoOpenDecode: 400,
      galleryScroll: 400,
      docPreviewOpen: 200,
      sectionNavigation: 800,
      unifiedSearch: 800,
      semanticSearchesWithResults: 500,
      encryptedBackup: 60,
      backupVerify: 60,
      isolatedRestore: 24,
      cancellationAndRecovery: 30,
      appRestart: 8
    },
    minFfmpegSpawns: 4,
    minPeakLiveWorkers: 1
  }
}

export function createEmptyOperationCounter() {
  return {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
    incomplete: 0
  }
}

export function createOperationMatrix() {
  return {
    scans: createEmptyOperationCounter(),
    vaultImports: createEmptyOperationCounter(),
    photoSemanticIndex: createEmptyOperationCounter(),
    docExtraction: createEmptyOperationCounter(),
    docOcr: createEmptyOperationCounter(),
    docSemanticIndex: createEmptyOperationCounter(),
    peopleRecognition: createEmptyOperationCounter(),
    videoProcessing: createEmptyOperationCounter(),
    videoPlaybackAndSeek: createEmptyOperationCounter(),
    photoOpenDecode: createEmptyOperationCounter(),
    galleryScroll: createEmptyOperationCounter(),
    docPreviewOpen: createEmptyOperationCounter(),
    sectionNavigation: createEmptyOperationCounter(),
    unifiedSearch: createEmptyOperationCounter(),
    encryptedBackup: createEmptyOperationCounter(),
    backupVerify: createEmptyOperationCounter(),
    isolatedRestore: createEmptyOperationCounter(),
    cancellationAndRecovery: createEmptyOperationCounter(),
    appRestart: createEmptyOperationCounter()
  }
}

/**
 * Evaluates a sustained stress run summary strictly and deterministically.
 * Priority: FAIL > BLOCKED_EXTERNAL_DEPENDENCY > INCOMPLETE > PASS.
 */
export function evaluateSustainedStressAcceptance(input) {
  const presetName = input?.preset ?? 'full-acceptance'
  const req = PRESET_REQUIREMENTS[presetName]
  if (!req) {
    return {
      resultClassification: 'FAIL',
      qualifiesForFullAcceptance: false,
      qualifiesForEightHourEndurance: false,
      preset: presetName,
      failureReasons: [`Unknown preset: ${presetName}`],
      incompleteReasons: [],
      blockedReasons: []
    }
  }

  const failureReasons = []
  const incompleteReasons = []
  const blockedReasons = []

  // 1. External dependency availability checks (fail closed if omitted)
  const deps = input.dependencies ?? {}
  if (deps.ffmpegAvailable !== true) blockedReasons.push('FFmpeg/FFprobe binary unavailable')
  if (deps.clipReady !== true) blockedReasons.push('CLIP ONNX model suite not ready')
  if (deps.bgeReady !== true) blockedReasons.push('BGE ONNX model suite not ready')
  if (deps.ocrReady !== true) blockedReasons.push('Tesseract OCR model suite not ready')
  if (deps.peopleReady !== true) blockedReasons.push('People & Pets ONNX model suite not ready')

  // 2. Hard failure conditions (crashes, unhandled errors, corruption, leaks, failed ops)
  const integrity = input.integrity ?? {}
  const counts = input.counts ?? {}
  const ops = input.operations ?? {}

  if ((counts.crashes ?? -1) !== 0) failureReasons.push(`Application crashes: ${counts.crashes}`)
  if ((counts.unhandledErrors ?? -1) !== 0) {
    failureReasons.push(`Unhandled runtime errors: ${counts.unhandledErrors}`)
  }
  if ((counts.errors ?? -1) !== 0) failureReasons.push(`Recorded errors: ${counts.errors}`)
  if ((integrity.originalMismatches ?? -1) !== 0) {
    failureReasons.push(`Original file mismatches: ${integrity.originalMismatches}`)
  }
  if (integrity.catalogIntegrity !== 'ok') {
    failureReasons.push(`Catalog integrity check failed: ${integrity.catalogIntegrity}`)
  }
  if ((integrity.foreignKeyViolations ?? -1) !== 0) {
    failureReasons.push(`Foreign-key violations: ${integrity.foreignKeyViolations}`)
  }
  if ((integrity.leftoverIncompleteRecoveryMarkers ?? -1) !== 0) {
    failureReasons.push(
      `Leftover incomplete recovery markers: ${integrity.leftoverIncompleteRecoveryMarkers}`
    )
  }
  if ((integrity.maxIdleChildFfmpeg ?? -1) !== 0) {
    failureReasons.push(
      `Orphan FFmpeg child processes during idle: ${integrity.maxIdleChildFfmpeg}`
    )
  }
  if ((integrity.restoreHashMismatches ?? -1) !== 0) {
    failureReasons.push(`Restored payload SHA-256 mismatches: ${integrity.restoreHashMismatches}`)
  }
  if ((integrity.restorePayloadsChecked ?? 0) < req.minOperations.isolatedRestore) {
    incompleteReasons.push(
      `Restored payload hashes checked ${integrity.restorePayloadsChecked ?? 0} < required ${req.minOperations.isolatedRestore}`
    )
  }
  if (input.unexpectedDisconnect === true) {
    failureReasons.push('Unexpected application or CDP disconnect')
  }

  for (const [opName, stat] of Object.entries(ops)) {
    if ((stat?.failed ?? 0) > 0) {
      failureReasons.push(`Operation ${opName} had ${stat.failed} failed attempt(s)`)
    }
    if ((stat?.incomplete ?? 0) > 0) {
      incompleteReasons.push(`Operation ${opName} had ${stat.incomplete} incomplete attempt(s)`)
    }
    if ((stat?.skipped ?? 0) > 0) {
      incompleteReasons.push(`Operation ${opName} had ${stat.skipped} skipped attempt(s)`)
    }
  }

  // 3. Duration & telemetry completeness checks
  if (input.gracefulStopRequested === true) {
    incompleteReasons.push('Graceful stop requested via --stop-file')
  }
  const activeMinutes = Number(input.actualActiveMinutes ?? 0)
  const idleMinutes = Number(input.actualIdleMinutes ?? 0)
  if (activeMinutes < req.minActiveMinutes) {
    incompleteReasons.push(
      `Active duration ${activeMinutes.toFixed(2)}m < required ${req.minActiveMinutes}m`
    )
  }
  if (idleMinutes < req.minIdleMinutes) {
    incompleteReasons.push(
      `Idle recovery duration ${idleMinutes.toFixed(2)}m < required ${req.minIdleMinutes}m`
    )
  }

  const telemetry = input.telemetry ?? {}
  const activeSamplesOk = Number(telemetry.activeSamplesOk ?? 0)
  const idleSamplesOk = Number(telemetry.idleSamplesOk ?? 0)
  const totalSamples = Number(telemetry.totalSamples ?? 0)
  const okSamples = activeSamplesOk + idleSamplesOk
  const ratio = totalSamples > 0 ? okSamples / totalSamples : 0
  if (activeSamplesOk < req.minTelemetryActiveSamples) {
    incompleteReasons.push(
      `Active telemetry samples ${activeSamplesOk} < required ${req.minTelemetryActiveSamples}`
    )
  }
  if (idleSamplesOk < req.minTelemetryIdleSamples) {
    incompleteReasons.push(
      `Idle telemetry samples ${idleSamplesOk} < required ${req.minTelemetryIdleSamples}`
    )
  }
  if (totalSamples === 0 || ratio < req.minTelemetrySuccessRatio) {
    incompleteReasons.push(
      `Telemetry success ratio ${(ratio * 100).toFixed(1)}% < required ${(req.minTelemetrySuccessRatio * 100).toFixed(1)}%`
    )
  }

  // 4. Originals verification count
  if ((integrity.originalsChecked ?? 0) < req.minOriginalsVerified) {
    incompleteReasons.push(
      `Originals verified ${integrity.originalsChecked ?? 0} < required ${req.minOriginalsVerified}`
    )
  }

  // 5. Verified SQLite catalog evidence (never trust clicks alone)
  const catalogRows = input.catalogEvidence ?? {}
  for (const [key, minVal] of Object.entries(req.minCatalogRows)) {
    const actual = Number(catalogRows[key] ?? 0)
    if (actual < minVal) {
      incompleteReasons.push(`Catalog evidence ${key}=${actual} < required ${minVal}`)
    }
  }

  // 6. Verified operation completions
  for (const [opKey, minVal] of Object.entries(req.minOperations)) {
    const actual =
      opKey === 'semanticSearchesWithResults'
        ? Number(counts.semanticSearchesWithResults ?? 0)
        : Number(ops[opKey]?.succeeded ?? 0)
    if (actual < minVal) {
      incompleteReasons.push(`Workload ${opKey}.succeeded=${actual} < required ${minVal}`)
    }
  }

  // 7. Worker & FFmpeg execution evidence
  const workers = input.workerEvidence ?? {}
  if (Number(workers.totalFfmpegSpawns ?? 0) < req.minFfmpegSpawns) {
    incompleteReasons.push(
      `FFmpeg subprocess spawns ${workers.totalFfmpegSpawns ?? 0} < required ${req.minFfmpegSpawns}`
    )
  }
  if (Number(workers.peakAppLiveWorkers ?? 0) < req.minPeakLiveWorkers) {
    incompleteReasons.push(
      `Peak live workers ${workers.peakAppLiveWorkers ?? 0} < required ${req.minPeakLiveWorkers}`
    )
  }

  let resultClassification = 'PASS'
  if (failureReasons.length > 0) resultClassification = 'FAIL'
  else if (blockedReasons.length > 0) resultClassification = 'BLOCKED_EXTERNAL_DEPENDENCY'
  else if (incompleteReasons.length > 0) resultClassification = 'INCOMPLETE'

  return {
    resultClassification,
    qualifiesForFullAcceptance:
      (presetName === 'full-acceptance' || presetName === 'endurance-8h') &&
      resultClassification === 'PASS',
    qualifiesForEightHourEndurance:
      presetName === 'endurance-8h' && resultClassification === 'PASS',
    preset: presetName,
    failureReasons,
    blockedReasons,
    incompleteReasons
  }
}
