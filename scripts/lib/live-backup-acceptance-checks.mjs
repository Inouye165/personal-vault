/**
 * Strict report evaluator, path-safety guards, and secret-leak guard for the
 * 20-step Personal Vault live backup acceptance runner (Physical USB and Live
 * Google Drive).
 */

import { existsSync, readdirSync } from 'node:fs'
import { join, parse, relative, resolve } from 'node:path'

export const REQUIRED_LIVE_ACCEPTANCE_STEP_IDS = Object.freeze([
  '01_clean_starting_state',
  '02_validate_synthetic_fixtures',
  '03_import_initial_seven_files',
  '04_confirm_six_unique_payloads_and_dedup',
  '05_create_encrypted_initial_backup',
  '06_verify_initial_backup',
  '07_restore_initial_snapshot',
  '08_verify_initial_restored_integrity',
  '09_import_two_incremental_additions',
  '10_confirm_nine_sources_eight_unique_payloads',
  '11_create_and_verify_incremental_backup',
  '12_confirm_payload_reuse_and_storage_growth',
  '13_restore_incremental_snapshot',
  '14_verify_incremental_restored_integrity',
  '15_recheck_initial_snapshot_independently_restorable',
  '16_verify_wrong_recovery_key_rejection',
  '17_verify_controlled_interruption_and_recovery',
  '18_confirm_restored_media_accessible',
  '19_verify_original_synthetic_files_unchanged',
  '20_confirm_restored_catalog_no_integrity_errors'
])

export const STORAGE_CLASSIFICATIONS = Object.freeze([
  'physical_usb',
  'live_google_drive',
  'local_fixed_disk_dry_run',
  'simulated_google_drive'
])

const SECRET_PATTERNS = [
  { label: 'PVK recovery key pattern', regex: /\bPVK-[A-Z0-9]{4,}/i },
  { label: 'Google OAuth client secret (GOCSPX-)', regex: /GOCSPX-[A-Za-z0-9_-]{6,}/ },
  { label: 'Google OAuth access token (ya29.)', regex: /ya29\.[A-Za-z0-9._-]{6,}/ },
  { label: 'Google OAuth refresh token (1//)', regex: /\b1\/\/[A-Za-z0-9_-]{8,}/ }
]

function normalizeForCompare(p) {
  return resolve(String(p || ''))
    .replace(/[\\/]+$/, '')
    .toLowerCase()
}

function isSameOrInside(parentDir, candidatePath) {
  const parentNorm = normalizeForCompare(parentDir)
  const candNorm = normalizeForCompare(candidatePath)
  if (!parentNorm || !candNorm) return false
  if (candNorm === parentNorm) return true
  const rel = relative(parentNorm, candNorm)
  return rel !== '' && !rel.startsWith('..') && !parse(rel).root
}

function getProtectedProductionRoots(env = process.env) {
  const roots = []
  if (env.APPDATA && env.APPDATA.trim()) {
    roots.push(join(env.APPDATA.trim(), 'personal-vault'))
  }
  if (env.LOCALAPPDATA && env.LOCALAPPDATA.trim()) {
    roots.push(join(env.LOCALAPPDATA.trim(), 'Programs', 'Personal Vault'))
    roots.push(join(env.LOCALAPPDATA.trim(), 'personal-vault-updater'))
  }
  return roots
}

/**
 * Throws if candidatePath matches or falls inside any protected production
 * Personal Vault profile, installation, or updater cache directory.
 */
export function assertNotProductionPath(candidatePath, label = 'path', env = process.env) {
  if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0) {
    throw new Error(`Expected explicit non-empty ${label}`)
  }
  const resolved = resolve(candidatePath.trim())
  for (const prodRoot of getProtectedProductionRoots(env)) {
    if (isSameOrInside(prodRoot, resolved)) {
      throw new Error(
        `Refusing ${label} inside protected production directory "${prodRoot}": "${resolved}"`
      )
    }
  }
  return resolved
}

/**
 * Validates that a local_fs backup destination path is explicitly provided,
 * is not a drive root, does not touch production directories, and does not
 * point to an existing non-empty directory (preventing overwrites).
 */
export function assertSafeLocalDestinationPath(targetPath, env = process.env) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new Error('Explicit non-empty local destination path is required')
  }
  const resolved = assertNotProductionPath(targetPath, 'local backup destination', env)
  const rootDrive = parse(resolved).root
  if (
    resolved.replace(/[\\/]+$/, '').toLowerCase() === rootDrive.replace(/[\\/]+$/, '').toLowerCase()
  ) {
    throw new Error(`Refusing drive root as backup destination: "${resolved}"`)
  }
  if (existsSync(resolved) && readdirSync(resolved).length > 0) {
    throw new Error(
      `Refusing non-empty backup destination directory (will not overwrite existing data): "${resolved}"`
    )
  }
  return resolved
}

/**
 * Throws if serialized report text contains any caller-registered secret value
 * or recognizable recovery-key / OAuth credential pattern.
 */
export function assertNoSecretsInReportText(serializedText, forbiddenSecrets = []) {
  const text = String(serializedText || '')
  for (const secret of forbiddenSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4 && text.includes(secret.trim())) {
      throw new Error('Refusing to write report: detected registered secret value in output text')
    }
  }
  for (const pat of SECRET_PATTERNS) {
    if (pat.regex.test(text)) {
      throw new Error(`Refusing to write report: detected leaked secret (${pat.label})`)
    }
  }
}

function checkVerifierResult(name, obj, expectedSchema, reasons) {
  if (!obj || typeof obj !== 'object') {
    reasons.push(`Missing verifier result: ${name}`)
    return
  }
  if (obj.exitCode !== 0) {
    reasons.push(`${name} exited nonzero (${obj.exitCode})`)
  }
  if (obj.jsonOk !== true) {
    reasons.push(`${name} JSON ok !== true`)
  }
  if (obj.actualSchema !== expectedSchema) {
    reasons.push(`${name} actualSchema=${obj.actualSchema} !== ${expectedSchema}`)
  }
}

/**
 * Evaluates a completed live acceptance report against every mandatory criterion.
 * Supports either `(report, 35)` or `(report, { expectedSchema: 35, requireLiveTarget: true })`.
 */
export function evaluateLiveAcceptanceReport(report, optionsOrSchema = 35) {
  const options =
    typeof optionsOrSchema === 'number'
      ? { expectedSchema: optionsOrSchema, requireLiveTarget: false }
      : { expectedSchema: 35, requireLiveTarget: false, ...(optionsOrSchema || {}) }
  const { expectedSchema, requireLiveTarget } = options

  const reasons = []
  const failedSteps = []

  if (!report || typeof report !== 'object') {
    return {
      ok: false,
      qualifiesForLiveAcceptance: false,
      failedSteps: ['report_missing'],
      reasons: ['Report object is missing']
    }
  }

  const stepsById = new Map()
  for (const step of Array.isArray(report.steps) ? report.steps : []) {
    if (step && typeof step.id === 'string') {
      stepsById.set(step.id, step)
    }
  }

  for (const id of REQUIRED_LIVE_ACCEPTANCE_STEP_IDS) {
    const step = stepsById.get(id)
    if (!step) {
      failedSteps.push(id)
      reasons.push(`Missing mandatory step: ${id}`)
    } else if (step.status !== 'PASS') {
      failedSteps.push(id)
      reasons.push(`Step ${id} did not pass (status=${step.status})`)
    }
  }

  if (report.destinationKind === 'google_drive') {
    if (report.oauth?.isSimulated === true) {
      reasons.push('Simulated Google Drive is not accepted for live Google Drive acceptance')
    }
    if (report.oauth?.status !== 'connected') {
      reasons.push(`Live Google Drive OAuth status is not connected (${report.oauth?.status})`)
    }
  }

  if (
    report.initialVaultState?.fileLocations !== 7 ||
    report.initialVaultState?.uniquePayloads !== 6 ||
    report.initialVaultState?.deduplicatedGroups !== 1
  ) {
    reasons.push(
      `Initial vault state mismatch: expected 7 files / 6 unique / 1 dedup group, got ${JSON.stringify(report.initialVaultState)}`
    )
  }

  if (
    report.incrementalVaultState?.fileLocations !== 9 ||
    report.incrementalVaultState?.uniquePayloads !== 8
  ) {
    reasons.push(
      `Incremental vault state mismatch: expected 9 files / 8 unique, got ${JSON.stringify(report.incrementalVaultState)}`
    )
  }

  if (
    !(report.incrementalBackup?.reusedChunkCount > 0) ||
    !(report.incrementalBackup?.writtenChunkCount > 0)
  ) {
    reasons.push(
      `Incremental backup must show both reusedChunkCount > 0 and writtenChunkCount > 0; got ${JSON.stringify(report.incrementalBackup)}`
    )
  }

  checkVerifierResult('initialRestoreVerify', report.initialRestoreVerify, expectedSchema, reasons)
  checkVerifierResult(
    'incrementalRestoreVerify',
    report.incrementalRestoreVerify,
    expectedSchema,
    reasons
  )
  checkVerifierResult(
    'initialRecheckRestoreVerify',
    report.initialRecheckRestoreVerify,
    expectedSchema,
    reasons
  )
  checkVerifierResult(
    'finalCatalogIntegrityVerify',
    report.finalCatalogIntegrityVerify,
    expectedSchema,
    reasons
  )

  if (
    report.wrongKeyCheck?.rejectedCheckKey !== true ||
    report.wrongKeyCheck?.rejectedRestore !== true ||
    report.wrongKeyCheck?.partialArtifactsPresent !== false
  ) {
    reasons.push(`Wrong recovery key rejection incomplete: ${JSON.stringify(report.wrongKeyCheck)}`)
  }

  if (
    report.interruptionRecovery?.interruptedStatus !== 'cancelled' ||
    report.interruptionRecovery?.priorSnapshotStillValid !== true ||
    report.interruptionRecovery?.recoveryBackupCompleted !== true ||
    report.interruptionRecovery?.recoverySnapshotVerified !== true
  ) {
    reasons.push(
      `Controlled interruption and recovery incomplete: ${JSON.stringify(report.interruptionRecovery)}`
    )
  }

  if (
    report.restoredMediaAccess?.photosReady !== 3 ||
    report.restoredMediaAccess?.videoPlayable !== true ||
    report.restoredMediaAccess?.documentsExtracted !== 4 ||
    report.restoredMediaAccess?.rendererErrors !== 0
  ) {
    reasons.push(
      `Restored media access check incomplete: ${JSON.stringify(report.restoredMediaAccess)}`
    )
  }

  if (report.sourceInvariance?.totalVerified !== 9 || report.sourceInvariance?.mismatches !== 0) {
    reasons.push(
      `Original synthetic source invariance failed: ${JSON.stringify(report.sourceInvariance)}`
    )
  }

  const isLiveUsb =
    report.destinationKind === 'local_fs' && report.storageClassification === 'physical_usb'
  const isLiveDrive =
    report.destinationKind === 'google_drive' &&
    report.storageClassification === 'live_google_drive' &&
    report.oauth?.isSimulated === false &&
    report.oauth?.status === 'connected'

  const baseOk = failedSteps.length === 0 && reasons.length === 0
  const qualifiesForLiveAcceptance = baseOk && (isLiveUsb || isLiveDrive)

  if (requireLiveTarget && !qualifiesForLiveAcceptance) {
    reasons.push(
      `Target storage classification '${report.storageClassification ?? 'unset'}' does not qualify as live hardware/cloud acceptance`
    )
  }

  return {
    ok: baseOk && (!requireLiveTarget || qualifiesForLiveAcceptance),
    qualifiesForLiveAcceptance,
    failedSteps,
    reasons
  }
}
