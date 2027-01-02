// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REQUIRED_LIVE_ACCEPTANCE_STEP_IDS,
  STORAGE_CLASSIFICATIONS,
  assertNoSecretsInReportText,
  assertNotProductionPath,
  assertSafeLocalDestinationPath,
  evaluateLiveAcceptanceReport
} from '../../scripts/lib/live-backup-acceptance-checks.mjs'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePassingReport(
  destinationKind: 'local_fs' | 'google_drive' = 'local_fs',
  storageClassification?: string
) {
  const cls =
    storageClassification ??
    (destinationKind === 'google_drive' ? 'live_google_drive' : 'physical_usb')
  return {
    destinationKind,
    storageClassification: cls,
    applicationCommitSha: '044e2e32463f18215ca23ed035ead6c626249002',
    verificationToolingCommitSha: '94fb05ecb74c025c3430ae9b6848bef8a261c615',
    steps: REQUIRED_LIVE_ACCEPTANCE_STEP_IDS.map((id: string) => ({
      id,
      status: 'PASS' as const,
      detail: `${id} ok`
    })),
    oauth:
      destinationKind === 'google_drive'
        ? { status: 'connected', isSimulated: false, accountMasked: 'd***@gmail.com' }
        : { status: 'disabled', isSimulated: false, accountMasked: null },
    initialVaultState: {
      fileLocations: 7,
      uniquePayloads: 6,
      deduplicatedGroups: 1
    },
    incrementalVaultState: {
      fileLocations: 9,
      uniquePayloads: 8
    },
    incrementalBackup: {
      reusedChunkCount: 6,
      writtenChunkCount: 2,
      transferredBytes: 4096
    },
    initialRestoreVerify: { exitCode: 0, jsonOk: true, actualSchema: 35 },
    incrementalRestoreVerify: { exitCode: 0, jsonOk: true, actualSchema: 35 },
    initialRecheckRestoreVerify: { exitCode: 0, jsonOk: true, actualSchema: 35 },
    finalCatalogIntegrityVerify: { exitCode: 0, jsonOk: true, actualSchema: 35 },
    wrongKeyCheck: {
      rejectedCheckKey: true,
      rejectedRestore: true,
      partialArtifactsPresent: false
    },
    interruptionRecovery: {
      interruptedStatus: 'cancelled',
      priorSnapshotStillValid: true,
      recoveryBackupCompleted: true,
      recoverySnapshotVerified: true
    },
    restoredMediaAccess: {
      photosReady: 3,
      videoPlayable: true,
      documentsExtracted: 4,
      rendererErrors: 0
    },
    sourceInvariance: {
      totalVerified: 9,
      mismatches: 0
    }
  }
}

describe('live backup acceptance report checks (TDD)', () => {
  it('defines exactly 20 ordered mandatory step IDs', () => {
    expect(REQUIRED_LIVE_ACCEPTANCE_STEP_IDS).toHaveLength(20)
    expect(new Set(REQUIRED_LIVE_ACCEPTANCE_STEP_IDS).size).toBe(20)
  })

  it('accepts a complete passing local_fs physical_usb and live google_drive report', () => {
    expect(evaluateLiveAcceptanceReport(makePassingReport('local_fs', 'physical_usb'))).toEqual({
      ok: true,
      qualifiesForLiveAcceptance: true,
      failedSteps: [],
      reasons: []
    })
    expect(
      evaluateLiveAcceptanceReport(makePassingReport('google_drive', 'live_google_drive'))
    ).toEqual({
      ok: true,
      qualifiesForLiveAcceptance: true,
      failedSteps: [],
      reasons: []
    })
  })

  it('never classifies local fixed-disk dry runs or simulated Drive as live acceptance', () => {
    expect(STORAGE_CLASSIFICATIONS).toEqual([
      'physical_usb',
      'live_google_drive',
      'local_fixed_disk_dry_run',
      'simulated_google_drive'
    ])

    const dryRun = makePassingReport('local_fs', 'local_fixed_disk_dry_run')
    const dryOk = evaluateLiveAcceptanceReport(dryRun, { requireLiveTarget: false })
    expect(dryOk.ok).toBe(true)
    expect(dryOk.qualifiesForLiveAcceptance).toBe(false)

    const dryStrict = evaluateLiveAcceptanceReport(dryRun, { requireLiveTarget: true })
    expect(dryStrict.ok).toBe(false)
    expect(dryStrict.qualifiesForLiveAcceptance).toBe(false)

    const simDrive = makePassingReport('google_drive', 'simulated_google_drive')
    simDrive.oauth.isSimulated = true
    const simStrict = evaluateLiveAcceptanceReport(simDrive, { requireLiveTarget: true })
    expect(simStrict.ok).toBe(false)
    expect(simStrict.qualifiesForLiveAcceptance).toBe(false)
  })

  it('blocks production paths and unsafe local destination targets', () => {
    const fakeEnv = {
      APPDATA: 'C:\\Users\\Example\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Example\\AppData\\Local'
    }
    expect(() =>
      assertNotProductionPath(
        'C:\\Users\\Example\\AppData\\Roaming\\personal-vault',
        'profile',
        fakeEnv
      )
    ).toThrow(/production/i)
    expect(() =>
      assertNotProductionPath(
        'C:\\Users\\Example\\AppData\\Roaming\\personal-vault\\nested',
        'profile',
        fakeEnv
      )
    ).toThrow(/production/i)
    expect(() =>
      assertNotProductionPath(
        'C:\\Users\\Example\\AppData\\Local\\Programs\\Personal Vault',
        'app',
        fakeEnv
      )
    ).toThrow(/production/i)
    expect(() =>
      assertNotProductionPath(
        'C:\\Users\\Example\\AppData\\Local\\personal-vault-updater',
        'temp',
        fakeEnv
      )
    ).toThrow(/production/i)

    expect(() => assertSafeLocalDestinationPath('', fakeEnv)).toThrow(/explicit/i)
    expect(() => assertSafeLocalDestinationPath('C:\\', fakeEnv)).toThrow(/drive root/i)
    expect(() =>
      assertSafeLocalDestinationPath(
        'C:\\Users\\Example\\AppData\\Roaming\\personal-vault\\backup',
        fakeEnv
      )
    ).toThrow(/production/i)

    const nonEmpty = mkdtempSync(join(tmpdir(), 'pv-nonempty-dest-'))
    tempDirs.push(nonEmpty)
    writeFileSync(join(nonEmpty, 'existing.bin'), 'keep-me', 'utf8')
    expect(() => assertSafeLocalDestinationPath(nonEmpty, fakeEnv)).toThrow(/non-empty/i)

    const empty = mkdtempSync(join(tmpdir(), 'pv-empty-dest-'))
    tempDirs.push(empty)
    mkdirSync(join(empty, 'fresh-sub'), { recursive: true })
    expect(() => assertSafeLocalDestinationPath(join(empty, 'fresh-sub'), fakeEnv)).not.toThrow()
  })

  it('rejects simulated Google Drive substituted for live Google Drive acceptance', () => {
    const r = makePassingReport('google_drive')
    r.oauth.isSimulated = true
    const evalRes = evaluateLiveAcceptanceReport(r)
    expect(evalRes.ok).toBe(false)
    expect(evalRes.reasons.some((s: string) => /simulated/i.test(s))).toBe(true)
  })

  it('rejects missing steps or any non-PASS step', () => {
    const missing = makePassingReport()
    missing.steps = missing.steps.slice(0, 19)
    expect(evaluateLiveAcceptanceReport(missing).ok).toBe(false)

    const failed = makePassingReport()
    failed.steps[7]!.status = 'FAIL' as unknown as 'PASS'
    const evalRes = evaluateLiveAcceptanceReport(failed)
    expect(evalRes.ok).toBe(false)
    expect(evalRes.failedSteps).toContain('08_verify_initial_restored_integrity')
  })

  it('requires BOTH exitCode === 0 AND jsonOk === true AND actualSchema === 35 on every verifier check', () => {
    const badExit = makePassingReport()
    badExit.initialRestoreVerify.exitCode = 1
    expect(evaluateLiveAcceptanceReport(badExit).ok).toBe(false)

    const badJson = makePassingReport()
    badJson.incrementalRestoreVerify.jsonOk = false
    expect(evaluateLiveAcceptanceReport(badJson).ok).toBe(false)

    const badSchema = makePassingReport()
    badSchema.finalCatalogIntegrityVerify.actualSchema = 34
    expect(evaluateLiveAcceptanceReport(badSchema).ok).toBe(false)
  })

  it('rejects invalid dedup counts, zero chunk reuse, weak wrong-key check, incomplete recovery, missing media, or source drift', () => {
    const badDedup = makePassingReport()
    badDedup.initialVaultState.uniquePayloads = 7
    expect(evaluateLiveAcceptanceReport(badDedup).ok).toBe(false)

    const noReuse = makePassingReport()
    noReuse.incrementalBackup.reusedChunkCount = 0
    expect(evaluateLiveAcceptanceReport(noReuse).ok).toBe(false)

    const badKey = makePassingReport()
    badKey.wrongKeyCheck.partialArtifactsPresent = true
    expect(evaluateLiveAcceptanceReport(badKey).ok).toBe(false)

    const badRecovery = makePassingReport()
    badRecovery.interruptionRecovery.priorSnapshotStillValid = false
    expect(evaluateLiveAcceptanceReport(badRecovery).ok).toBe(false)

    const badMedia = makePassingReport()
    badMedia.restoredMediaAccess.videoPlayable = false
    expect(evaluateLiveAcceptanceReport(badMedia).ok).toBe(false)

    const badSource = makePassingReport()
    badSource.sourceInvariance.mismatches = 1
    expect(evaluateLiveAcceptanceReport(badSource).ok).toBe(false)
  })

  it('detects leaked recovery keys, OAuth secrets, access tokens, and refresh tokens', () => {
    expect(() =>
      assertNoSecretsInReportText('{"ok":true,"note":"clean"}', ['my-secret-value'])
    ).not.toThrow()
    expect(() =>
      assertNoSecretsInReportText('{"ok":true,"key":"my-secret-value"}', ['my-secret-value'])
    ).toThrow(/secret/i)
    expect(() => assertNoSecretsInReportText('{"k":"PVK-ABCD-1234-5678"}')).toThrow(/PVK-|secret/i)
    expect(() => assertNoSecretsInReportText('{"c":"GOCSPX-abcdef123456"}')).toThrow(
      /GOCSPX|secret/i
    )
    expect(() => assertNoSecretsInReportText('{"t":"ya29.a0AfH6SMBxyz"}')).toThrow(/ya29|secret/i)
    expect(() => assertNoSecretsInReportText('{"r":"1//0gAbCdEfGh"}')).toThrow(/refresh|secret/i)
  })
})
