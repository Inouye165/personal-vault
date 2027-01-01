// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createOperationMatrix,
  evaluateSustainedStressAcceptance
} from '../../scripts/lib/sustained-stress-acceptance.mjs'

function makePassingFullAcceptanceInput() {
  const ops = createOperationMatrix()
  ops.scans.succeeded = 6
  ops.vaultImports.succeeded = 6
  ops.photoSemanticIndex.succeeded = 1
  ops.docExtraction.succeeded = 1
  ops.docOcr.succeeded = 1
  ops.docSemanticIndex.succeeded = 1
  ops.peopleRecognition.succeeded = 1
  ops.videoProcessing.succeeded = 1
  ops.videoPlaybackAndSeek.succeeded = 30
  ops.photoOpenDecode.succeeded = 120
  ops.galleryScroll.succeeded = 120
  ops.docPreviewOpen.succeeded = 60
  ops.sectionNavigation.succeeded = 250
  ops.unifiedSearch.succeeded = 250
  ops.encryptedBackup.succeeded = 25
  ops.backupVerify.succeeded = 25
  ops.isolatedRestore.succeeded = 12
  ops.cancellationAndRecovery.succeeded = 12
  ops.appRestart.succeeded = 5
  return {
    preset: 'full-acceptance',
    actualActiveMinutes: 120.5,
    actualIdleMinutes: 10.2,
    unexpectedDisconnect: false,
    dependencies: {
      ffmpegAvailable: true,
      clipReady: true,
      bgeReady: true,
      ocrReady: true,
      peopleReady: true
    },
    counts: {
      errors: 0,
      crashes: 0,
      unhandledErrors: 0,
      semanticSearchesWithResults: 200
    },
    operations: ops,
    telemetry: {
      activeSamplesOk: 115,
      idleSamplesOk: 10,
      totalSamples: 125
    },
    integrity: {
      originalsChecked: 1080,
      originalMismatches: 0,
      catalogIntegrity: 'ok',
      foreignKeyViolations: 0,
      leftoverIncompleteRecoveryMarkers: 0,
      maxIdleChildFfmpeg: 0,
      restorePayloadsChecked: 500,
      restoreHashMismatches: 0
    },
    catalogEvidence: {
      photoSemanticEmbeddings: 700,
      documentOcrResults: 25,
      documentSemanticEmbeddings: 200,
      identityObservations: 20,
      identityEmbeddings: 20,
      videoKeyframes: 24,
      videoIdentityCompleted: 10,
      vaultCopies: 900
    },
    workerEvidence: {
      totalFfmpegSpawns: 12,
      peakAppLiveWorkers: 3
    }
  }
}

describe('Batch 5B: Sustained stress acceptance criteria regression suite', () => {
  it('accepts a genuinely complete full-acceptance campaign as PASS', () => {
    const res = evaluateSustainedStressAcceptance(makePassingFullAcceptanceInput())
    expect(res.resultClassification).toBe('PASS')
    expect(res.qualifiesForFullAcceptance).toBe(true)
    expect(res.failureReasons).toEqual([])
    expect(res.incompleteReasons).toEqual([])
    expect(res.blockedReasons).toEqual([])
  })

  it('rejects the historical Batch 5 summary (peopleIndexingStarted:false, ffmpeg:0, originals:20) as INCOMPLETE/BLOCKED', () => {
    const oldSummary = JSON.parse(
      readFileSync(
        join(process.cwd(), 'docs', 'benchmarks', 'batch5-packaged-sustained-summary.json'),
        'utf8'
      )
    )
    const res = evaluateSustainedStressAcceptance({
      preset: 'full-acceptance',
      actualActiveMinutes: 120,
      actualIdleMinutes: 10,
      dependencies: {
        ffmpegAvailable: true,
        clipReady: oldSummary.stagedRealModels.clip,
        bgeReady: oldSummary.stagedRealModels.bge,
        ocrReady: oldSummary.stagedRealModels.ocr,
        peopleReady: oldSummary.stagedRealModels.peopleIndexingStarted
      },
      counts: oldSummary.counts,
      operations: createOperationMatrix(),
      telemetry: { activeSamplesOk: 116, idleSamplesOk: 11, totalSamples: 127 },
      integrity: oldSummary.integrity,
      catalogEvidence: {},
      workerEvidence: {
        totalFfmpegSpawns: oldSummary.integrity.maxActiveChildFfmpeg,
        peakAppLiveWorkers: 1
      }
    })
    expect(res.resultClassification).not.toBe('PASS')
    expect(res.qualifiesForFullAcceptance).toBe(false)
    expect(res.blockedReasons.join(' ')).toMatch(/People & Pets/i)
    expect(res.incompleteReasons.length).toBeGreaterThan(5)
  })

  it('never allows smoke preset to qualify for full acceptance', () => {
    const input = makePassingFullAcceptanceInput()
    input.preset = 'smoke'
    const res = evaluateSustainedStressAcceptance(input)
    expect(res.resultClassification).toBe('PASS')
    expect(res.qualifiesForFullAcceptance).toBe(false)
  })

  it('classifies missing required model suites as BLOCKED_EXTERNAL_DEPENDENCY', () => {
    const input = makePassingFullAcceptanceInput()
    input.dependencies.peopleReady = false
    const res = evaluateSustainedStressAcceptance(input)
    expect(res.resultClassification).toBe('BLOCKED_EXTERNAL_DEPENDENCY')
    expect(res.qualifiesForFullAcceptance).toBe(false)
  })

  it('classifies missing FFmpeg binary as BLOCKED_EXTERNAL_DEPENDENCY', () => {
    const input = makePassingFullAcceptanceInput()
    input.dependencies.ffmpegAvailable = false
    const res = evaluateSustainedStressAcceptance(input)
    expect(res.resultClassification).toBe('BLOCKED_EXTERNAL_DEPENDENCY')
    expect(res.qualifiesForFullAcceptance).toBe(false)
  })

  it('classifies short active duration (<120m) or short idle (<10m) as INCOMPLETE', () => {
    const shortActive = makePassingFullAcceptanceInput()
    shortActive.actualActiveMinutes = 119.5
    expect(evaluateSustainedStressAcceptance(shortActive).resultClassification).toBe('INCOMPLETE')

    const shortIdle = makePassingFullAcceptanceInput()
    shortIdle.actualIdleMinutes = 9.5
    expect(evaluateSustainedStressAcceptance(shortIdle).resultClassification).toBe('INCOMPLETE')
  })

  it('classifies zero People & Pets observations, zero OCR, zero video keyframes, or zero restores as INCOMPLETE', () => {
    for (const field of [
      'identityObservations',
      'documentOcrResults',
      'documentSemanticEmbeddings',
      'photoSemanticEmbeddings',
      'videoKeyframes',
      'videoIdentityCompleted'
    ]) {
      const input = makePassingFullAcceptanceInput()
      ;(input.catalogEvidence as Record<string, number>)[field] = 0
      const res = evaluateSustainedStressAcceptance(input)
      expect(res.resultClassification).toBe('INCOMPLETE')
      expect(res.incompleteReasons.some((r) => r.includes(field))).toBe(true)
    }

    const noRestore = makePassingFullAcceptanceInput()
    noRestore.operations.isolatedRestore.succeeded = 0
    expect(evaluateSustainedStressAcceptance(noRestore).resultClassification).toBe('INCOMPLETE')

    const noRestoreHashes = makePassingFullAcceptanceInput()
    noRestoreHashes.integrity.restorePayloadsChecked = 0
    expect(evaluateSustainedStressAcceptance(noRestoreHashes).resultClassification).toBe(
      'INCOMPLETE'
    )

    const withIncompleteOp = makePassingFullAcceptanceInput()
    withIncompleteOp.operations.unifiedSearch.incomplete = 1
    expect(evaluateSustainedStressAcceptance(withIncompleteOp).resultClassification).toBe(
      'INCOMPLETE'
    )

    const missingDeps = makePassingFullAcceptanceInput()
    delete (missingDeps.dependencies as Record<string, unknown>).peopleReady
    expect(evaluateSustainedStressAcceptance(missingDeps).resultClassification).toBe(
      'BLOCKED_EXTERNAL_DEPENDENCY'
    )

    const noCancel = makePassingFullAcceptanceInput()
    noCancel.operations.cancellationAndRecovery.succeeded = 0
    expect(evaluateSustainedStressAcceptance(noCancel).resultClassification).toBe('INCOMPLETE')
  })

  it('classifies missing FFmpeg execution evidence as INCOMPLETE', () => {
    const input = makePassingFullAcceptanceInput()
    input.workerEvidence.totalFfmpegSpawns = 0
    expect(evaluateSustainedStressAcceptance(input).resultClassification).toBe('INCOMPLETE')
  })

  it('classifies insufficient or degraded telemetry as INCOMPLETE', () => {
    const input = makePassingFullAcceptanceInput()
    input.telemetry.activeSamplesOk = 50
    input.telemetry.totalSamples = 120
    expect(evaluateSustainedStressAcceptance(input).resultClassification).toBe('INCOMPLETE')
  })

  it('classifies any recorded error, crash, disconnect, failed op, corruption, FK, marker, or idle FFmpeg as FAIL', () => {
    const mutations: Array<(i: ReturnType<typeof makePassingFullAcceptanceInput>) => void> = [
      (i) => {
        i.counts.errors = 1
      },
      (i) => {
        i.counts.crashes = 1
      },
      (i) => {
        i.counts.unhandledErrors = 1
      },
      (i) => {
        i.unexpectedDisconnect = true
      },
      (i) => {
        i.integrity.originalMismatches = 1
      },
      (i) => {
        i.integrity.catalogIntegrity = 'corrupt'
      },
      (i) => {
        i.integrity.foreignKeyViolations = 2
      },
      (i) => {
        i.integrity.leftoverIncompleteRecoveryMarkers = 1
      },
      (i) => {
        i.integrity.maxIdleChildFfmpeg = 1
      },
      (i) => {
        i.integrity.restoreHashMismatches = 1
      },
      (i) => {
        i.operations.encryptedBackup.failed = 1
      }
    ]
    for (const mutate of mutations) {
      const input = makePassingFullAcceptanceInput()
      mutate(input)
      const res = evaluateSustainedStressAcceptance(input)
      expect(res.resultClassification).toBe('FAIL')
      expect(res.qualifiesForFullAcceptance).toBe(false)
    }
  })

  it('enforces strict endurance-8h acceptance thresholds (480m active + 30m idle + scaled counts)', () => {
    const makePassing8h = () => {
      const ops = createOperationMatrix()
      ops.scans.succeeded = 25
      ops.vaultImports.succeeded = 25
      ops.photoSemanticIndex.succeeded = 1
      ops.docExtraction.succeeded = 1
      ops.docOcr.succeeded = 1
      ops.docSemanticIndex.succeeded = 1
      ops.peopleRecognition.succeeded = 1
      ops.videoProcessing.succeeded = 1
      ops.videoPlaybackAndSeek.succeeded = 120
      ops.photoOpenDecode.succeeded = 500
      ops.galleryScroll.succeeded = 500
      ops.docPreviewOpen.succeeded = 250
      ops.sectionNavigation.succeeded = 900
      ops.unifiedSearch.succeeded = 900
      ops.encryptedBackup.succeeded = 70
      ops.backupVerify.succeeded = 70
      ops.isolatedRestore.succeeded = 30
      ops.cancellationAndRecovery.succeeded = 35
      ops.appRestart.succeeded = 9
      return {
        ...makePassingFullAcceptanceInput(),
        preset: 'endurance-8h',
        actualActiveMinutes: 480.2,
        actualIdleMinutes: 30.1,
        counts: {
          errors: 0,
          crashes: 0,
          unhandledErrors: 0,
          semanticSearchesWithResults: 600
        },
        operations: ops,
        telemetry: {
          activeSamplesOk: 450,
          idleSamplesOk: 30,
          totalSamples: 480
        }
      }
    }

    const pass = evaluateSustainedStressAcceptance(makePassing8h())
    expect(pass.resultClassification).toBe('PASS')
    expect(pass.qualifiesForFullAcceptance).toBe(true)
    expect(pass.qualifiesForEightHourEndurance).toBe(true)

    const shortActive = makePassing8h()
    shortActive.actualActiveMinutes = 479.5
    const rActive = evaluateSustainedStressAcceptance(shortActive)
    expect(rActive.resultClassification).toBe('INCOMPLETE')
    expect(rActive.qualifiesForEightHourEndurance).toBe(false)

    const shortIdle = makePassing8h()
    shortIdle.actualIdleMinutes = 29
    const rIdle = evaluateSustainedStressAcceptance(shortIdle)
    expect(rIdle.resultClassification).toBe('INCOMPLETE')
    expect(rIdle.qualifiesForEightHourEndurance).toBe(false)

    const lowBackups = makePassing8h()
    lowBackups.operations.encryptedBackup.succeeded = 59
    expect(evaluateSustainedStressAcceptance(lowBackups).resultClassification).toBe('INCOMPLETE')
    expect(evaluateSustainedStressAcceptance(lowBackups).qualifiesForEightHourEndurance).toBe(false)

    // full-acceptance (120m) never sets qualifiesForEightHourEndurance
    const full120 = evaluateSustainedStressAcceptance(makePassingFullAcceptanceInput())
    expect(full120.qualifiesForFullAcceptance).toBe(true)
    expect(full120.qualifiesForEightHourEndurance).toBe(false)

    // gracefulStopRequested downgrades even complete metrics to INCOMPLETE
    const stopped = evaluateSustainedStressAcceptance({
      ...makePassing8h(),
      gracefulStopRequested: true
    })
    expect(stopped.resultClassification).toBe('INCOMPLETE')
    expect(stopped.qualifiesForFullAcceptance).toBe(false)
    expect(stopped.qualifiesForEightHourEndurance).toBe(false)

    // unknown preset always returns qualifiesForEightHourEndurance: false
    const unknownPreset = evaluateSustainedStressAcceptance({
      ...makePassing8h(),
      preset: 'nonexistent'
    })
    expect(unknownPreset.resultClassification).toBe('FAIL')
    expect(unknownPreset.qualifiesForEightHourEndurance).toBe(false)
  })
})
