import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cloud,
  FolderOpen,
  HardDrive,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  XCircle
} from 'lucide-react'
import type {
  AttachedUsbDriveDto,
  BackupCheckRecoveryKeyResponse,
  BackupDestinationRecordDto,
  BackupDestinationStatusDto,
  BackupGoogleDriveAuthStatusDto,
  BackupGoogleDriveFolderDto,
  BackupRecoveryPointSummary,
  BackupRestoreProgressEvent,
  BackupRestoreResponse
} from '../../../../shared/validation/backup-ipc-schemas'
import {
  formatBackupError,
  formatCount,
  formatMediaBreakdown,
  formatStorageSize,
  formatTimestamp,
  getDestinationFriendlyLabel,
  getRecoveryPointHeadline,
  getSnapshotCountLabel,
  isSimulatedDriveDestination,
  redactSecretFromText
} from './backup-utils'

const KEY_CHECK_TIMEOUT_MS = 30_000

export type GuidedRestoreStep =
  'find' | 'connect' | 'pick_point' | 'key' | 'location' | 'review' | 'restoring' | 'done'

const STEP_LABELS: readonly { readonly id: GuidedRestoreStep; readonly label: string }[] = [
  { id: 'find', label: 'Find backup' },
  { id: 'connect', label: 'Connect' },
  { id: 'pick_point', label: 'Recovery point' },
  { id: 'key', label: 'Recovery key' },
  { id: 'location', label: 'Save to' },
  { id: 'review', label: 'Review' },
  { id: 'restoring', label: 'Restore' },
  { id: 'done', label: 'Done' }
]

export interface GuidedRestoreWizardProps {
  readonly destinations: readonly BackupDestinationRecordDto[]
  readonly destinationStatuses: readonly BackupDestinationStatusDto[]
  readonly googleDriveAuth: BackupGoogleDriveAuthStatusDto | null
  readonly testModeEnabled: boolean
  readonly onConnectGoogleDrive: () => Promise<void>
  readonly onClose: () => void
}

export function GuidedRestoreWizard({
  destinations,
  destinationStatuses,
  googleDriveAuth,
  testModeEnabled,
  onConnectGoogleDrive,
  onClose
}: GuidedRestoreWizardProps): ReactElement {
  const [step, setStep] = useState<GuidedRestoreStep>('find')
  const [sourceKind, setSourceKind] = useState<'local_fs' | 'google_drive'>('local_fs')
  const [repoDir, setRepoDir] = useState('')
  const [driveFolderId, setDriveFolderId] = useState('')
  const [driveFolderName, setDriveFolderName] = useState('')
  const [expectedRepoId, setExpectedRepoId] = useState<string | undefined>(undefined)
  const [sourceLabel, setSourceLabel] = useState('')
  const [usbDrives, setUsbDrives] = useState<AttachedUsbDriveDto[]>([])
  const [driveFolders, setDriveFolders] = useState<BackupGoogleDriveFolderDto[]>([])
  const [loadingList, setLoadingList] = useState(false)
  const [recoveryPoints, setRecoveryPoints] = useState<BackupRecoveryPointSummary[]>([])
  const [selectedSnapshotId, setSelectedSnapshotId] = useState('')
  const [recoverySecret, setRecoverySecret] = useState('')
  const [keyCheckState, setKeyCheckState] = useState<
    'not_checked' | 'checking' | 'verified' | 'failed'
  >('not_checked')
  const [keyCheckResult, setKeyCheckResult] = useState<BackupCheckRecoveryKeyResponse | null>(null)
  const [targetProfileDir, setTargetProfileDir] = useState('')
  const [targetVaultDir, setTargetVaultDir] = useState('')
  const [useDefaultLocation, setUseDefaultLocation] = useState(true)
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null)
  const [restoreProgress, setRestoreProgress] = useState<BackupRestoreProgressEvent | null>(null)
  const [isCancellingRestore, setIsCancellingRestore] = useState(false)
  const [wasRestoreCancelled, setWasRestoreCancelled] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const keyCheckRequestIdRef = useRef(0)
  const loadListRequestIdRef = useRef(0)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    const unsubscribeRestore = window.api?.onBackupRestoreProgress?.((evt) => {
      if (!isMountedRef.current) return
      if (evt.phase === 'completed' || evt.phase === 'failed' || evt.phase === 'cancelled') {
        setRestoreProgress(null)
      } else {
        setRestoreProgress(evt)
      }
    })
    return () => {
      isMountedRef.current = false
      keyCheckRequestIdRef.current += 1
      loadListRequestIdRef.current += 1
      unsubscribeRestore?.()
    }
  }, [])

  const invalidatePendingKeyCheck = useCallback(() => {
    keyCheckRequestIdRef.current += 1
  }, [])

  const resetSourceVerificationState = useCallback(() => {
    invalidatePendingKeyCheck()
    loadListRequestIdRef.current += 1
    setLoadingList(false)
    setExpectedRepoId(undefined)
    setRecoveryPoints([])
    setSelectedSnapshotId('')
    setRecoverySecret('')
    setKeyCheckState('not_checked')
    setKeyCheckResult(null)
  }, [invalidatePendingKeyCheck])

  const selectedPoint = recoveryPoints.find((rp) => rp.snapshotId === selectedSnapshotId) ?? null
  const isSimDrive = Boolean(
    googleDriveAuth?.isSimulated || driveFolderId.startsWith('pv-sim-drive-')
  )
  const statusByDestId = new Map(destinationStatuses.map((s) => [s.destinationId, s]))

  const refreshUsbDrives = useCallback(async () => {
    if (typeof window.api?.listUsbDrives !== 'function') return
    try {
      const res = await window.api.listUsbDrives({ forceRefresh: true })
      setUsbDrives(Array.isArray(res?.drives) ? res.drives : [])
    } catch {
      // ignore discovery error in non-Windows environments
    }
  }, [])

  const isDriveSimulated = Boolean(googleDriveAuth?.isSimulated)

  useEffect(() => {
    let cancelled = false
    if (typeof window.api?.listUsbDrives !== 'function') return
    void window.api
      .listUsbDrives({ forceRefresh: true })
      .then((res) => {
        if (!cancelled) setUsbDrives(Array.isArray(res?.drives) ? res.drives : [])
      })
      .catch(() => {
        // ignore discovery error in non-Windows environments
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    if (sourceKind !== 'google_drive' || googleDriveAuth?.status !== 'connected') return
    if (typeof window.api?.listGoogleDriveFolders !== 'function') return
    void window.api
      .listGoogleDriveFolders({})
      .then((list) => {
        if (cancelled) return
        setDriveFolders(list)
        if (!driveFolderId && list[0]) {
          setDriveFolderId(list[0].id)
          setDriveFolderName(list[0].name)
          setSourceLabel(
            isDriveSimulated
              ? `Google Drive (Simulated) · ${list[0].name}`
              : `Google Drive · ${list[0].name}`
          )
        }
      })
      .catch(() => {
        // handled when user advances
      })
    return () => {
      cancelled = true
    }
  }, [driveFolderId, googleDriveAuth?.status, isDriveSimulated, sourceKind])

  const setFormattedError = useCallback(
    (err: unknown, operation: 'restore' | 'setup' = 'restore'): void => {
      const f = formatBackupError(err, { operation })
      if (f.isCancelled) {
        setWasRestoreCancelled(true)
        setErrorMsg(null)
        setErrorDetail(null)
        return
      }
      setWasRestoreCancelled(false)
      setErrorMsg(redactSecretFromText(f.message, recoverySecret))
      setErrorDetail(
        f.technicalDetail ? redactSecretFromText(f.technicalDetail, recoverySecret) : null
      )
    },
    [recoverySecret]
  )

  const clearError = (): void => {
    setErrorMsg(null)
    setErrorDetail(null)
    setWasRestoreCancelled(false)
  }

  const loadRecoveryPoints = async (): Promise<boolean> => {
    clearError()
    const reqId = loadListRequestIdRef.current + 1
    loadListRequestIdRef.current = reqId
    setLoadingList(true)
    try {
      const res =
        sourceKind === 'google_drive'
          ? await window.api.listRecoveryPoints({
              destinationKind: 'google_drive',
              driveFolderId,
              expectedRepositoryId: expectedRepoId
            })
          : await window.api.listRecoveryPoints({
              destinationKind: 'local_fs',
              backupRepoDir: repoDir,
              expectedRepositoryId: expectedRepoId
            })
      if (!isMountedRef.current || loadListRequestIdRef.current !== reqId) {
        return false
      }
      setRecoveryPoints(res.recoveryPoints)
      const firstComplete = res.recoveryPoints.find((rp) => rp.isComplete)
      setSelectedSnapshotId(firstComplete?.snapshotId ?? res.recoveryPoints[0]?.snapshotId ?? '')
      if (res.repositoryId) setExpectedRepoId(res.repositoryId)
      return true
    } catch (err) {
      if (!isMountedRef.current || loadListRequestIdRef.current !== reqId) {
        return false
      }
      setFormattedError(err)
      setRecoveryPoints([])
      return false
    } finally {
      if (isMountedRef.current && loadListRequestIdRef.current === reqId) {
        setLoadingList(false)
      }
    }
  }

  const handleCheckKey = async (): Promise<boolean> => {
    if (!selectedSnapshotId) return false
    if (keyCheckState === 'checking') return false
    clearError()
    const requestId = keyCheckRequestIdRef.current + 1
    keyCheckRequestIdRef.current = requestId
    setKeyCheckResult(null)

    const isEncryptedPoint =
      sourceKind === 'google_drive' ||
      (selectedPoint?.integrityStatus === 'sealed_unverified' &&
        selectedPoint?.vaultCopyCount === null)
    if (isEncryptedPoint && !recoverySecret.trim()) {
      setKeyCheckState('failed')
      setErrorMsg('Enter your recovery key to unlock this encrypted backup.')
      setErrorDetail(null)
      return false
    }

    // Fail closed: never allow a restore to proceed if key verification is unavailable.
    if (typeof window.api?.checkBackupRecoveryKey !== 'function') {
      setKeyCheckState('failed')
      setErrorMsg(
        'Recovery key verification is unavailable right now. Restart Personal Vault and try again.'
      )
      setErrorDetail(null)
      return false
    }

    setKeyCheckState('checking')
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('Checking your recovery key took too long. Please try again.'))
        }, KEY_CHECK_TIMEOUT_MS)
      })
      const res = await Promise.race([
        window.api.checkBackupRecoveryKey({
          destinationKind: sourceKind,
          backupRepoDir: sourceKind === 'local_fs' ? repoDir : undefined,
          driveFolderId: sourceKind === 'google_drive' ? driveFolderId : undefined,
          snapshotId: selectedSnapshotId,
          expectedRepositoryId: expectedRepoId,
          recoverySecret: recoverySecret.trim() || undefined
        }),
        timeoutPromise
      ])
      if (!isMountedRef.current || keyCheckRequestIdRef.current !== requestId) {
        return false
      }
      setKeyCheckResult(res)
      if (res && res.valid === true) {
        setKeyCheckState('verified')
        return true
      }
      setKeyCheckState('failed')
      setErrorMsg(
        redactSecretFromText(
          res?.message ?? "That recovery key doesn't match this backup.",
          recoverySecret
        )
      )
      setErrorDetail(
        res?.diagnosticDetail ? redactSecretFromText(res.diagnosticDetail, recoverySecret) : null
      )
      return false
    } catch (err) {
      if (!isMountedRef.current || keyCheckRequestIdRef.current !== requestId) {
        return false
      }
      setKeyCheckState('failed')
      setFormattedError(err)
      return false
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle)
      }
    }
  }

  const handleRunRestore = async (): Promise<void> => {
    if (keyCheckState !== 'verified') {
      setErrorMsg('Verify your recovery key before starting the restore.')
      setErrorDetail(null)
      setStep('key')
      return
    }
    clearError()
    setRestoreProgress(null)
    setIsCancellingRestore(false)
    setStep('restoring')
    try {
      const hasVault =
        keyCheckResult?.vaultCopyCount !== null && (keyCheckResult?.vaultCopyCount ?? 0) > 0
      const res = await window.api.restoreRecoveryPoint({
        destinationKind: sourceKind,
        backupRepoDir: sourceKind === 'local_fs' ? repoDir : undefined,
        driveFolderId: sourceKind === 'google_drive' ? driveFolderId : undefined,
        snapshotId: selectedSnapshotId,
        expectedRepositoryId: expectedRepoId,
        recoverySecret: recoverySecret.trim() || undefined,
        targetProfileDir:
          !useDefaultLocation && targetProfileDir.trim() ? targetProfileDir.trim() : undefined,
        targetVaultDir:
          !useDefaultLocation && targetVaultDir.trim()
            ? targetVaultDir.trim()
            : hasVault || selectedPoint?.vaultCopyCount
              ? undefined
              : null,
        sourceLabel: sourceLabel || undefined,
        backupDateMs: selectedPoint?.completedAtMs ?? selectedPoint?.createdAtMs ?? undefined
      })
      if (isMountedRef.current) {
        setRecoverySecret('')
        setRestoreProgress(null)
        setIsCancellingRestore(false)
        setRestoreResult(res)
        setStep('done')
      }
    } catch (err) {
      if (isMountedRef.current) {
        setRestoreProgress(null)
        setIsCancellingRestore(false)
        setFormattedError(err, 'restore')
        setStep('review')
      }
    }
  }

  const handleCancelRestore = async (): Promise<void> => {
    if (isCancellingRestore) return
    setIsCancellingRestore(true)
    try {
      await window.api.cancelRestore?.({})
    } catch {
      // Restore promise rejection will surface any status cleanly.
    }
  }

  const handleSelectSavedDestination = (dest: BackupDestinationRecordDto): void => {
    clearError()
    resetSourceVerificationState()
    const st = statusByDestId.get(dest.id)
    const sim = isSimulatedDriveDestination(dest, googleDriveAuth)
    setSourceLabel(getDestinationFriendlyLabel(dest, st, sim))
    setExpectedRepoId(dest.repositoryId ?? undefined)
    if (dest.kind === 'google_drive') {
      setSourceKind('google_drive')
      setDriveFolderId(dest.targetPath ?? '')
      setDriveFolderName(st?.folderName ?? dest.name)
      setRepoDir('')
    } else {
      setSourceKind('local_fs')
      setRepoDir(dest.targetPath ?? '')
      setDriveFolderId('')
    }
    setStep('connect')
  }

  const handleBrowseLocalBackup = async (): Promise<void> => {
    const res = await window.api.selectBackupDirectory({
      title: 'Choose the folder containing your Personal Vault backup'
    })
    if (!res.canceled && res.directoryPath) {
      clearError()
      resetSourceVerificationState()
      setSourceKind('local_fs')
      setRepoDir(res.directoryPath)
      setSourceLabel(res.directoryPath)
      setStep('connect')
    }
  }

  const currentIdx = STEP_LABELS.findIndex((s) => s.id === step)

  return (
    <article
      className="backup-card backup-guided-restore"
      data-testid="guided-restore-wizard"
      aria-labelledby="guided-restore-heading"
    >
      <div className="backup-card-header">
        <div>
          <h3 id="guided-restore-heading">Restore from a backup</h3>
          <p className="backup-card-subtitle">
            Personal Vault restores your saved copies and library details into a separate safe
            folder so your current library and original files are never overwritten.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={step === 'restoring'}
          title={
            step === 'restoring'
              ? 'Please wait for the restore to finish before closing.'
              : undefined
          }
          onClick={onClose}
        >
          Close
        </button>
      </div>

      <ol
        className="backup-wizard-stepper"
        aria-label={`Restore step ${currentIdx + 1} of ${STEP_LABELS.length}`}
      >
        {STEP_LABELS.map((item, idx) => {
          const isCurrent = idx === currentIdx
          const isDone = idx < currentIdx
          return (
            <li
              key={item.id}
              className={`backup-wizard-step-item${isCurrent ? ' is-active' : ''}${isDone ? ' is-done' : ''}`}
              aria-current={isCurrent ? 'step' : undefined}
            >
              <span className="backup-wizard-step-dot" aria-hidden="true">
                {idx + 1}
              </span>
              <span>{item.label}</span>
            </li>
          )
        })}
      </ol>

      {wasRestoreCancelled && (
        <div
          className="notice backup-callout backup-callout-warning"
          role="status"
          data-testid="guided-restore-cancelled"
        >
          <AlertTriangle size={18} aria-hidden="true" />
          <div style={{ flex: 1 }}>
            Restore cancelled. Your existing library hasn&apos;t been changed.
          </div>
        </div>
      )}

      {errorMsg && (
        <div
          className="notice notice-error backup-callout backup-callout-error"
          role="alert"
          data-testid="guided-restore-error"
        >
          <XCircle size={18} aria-hidden="true" />
          <div style={{ flex: 1 }}>
            <div>{errorMsg}</div>
            {errorDetail && (
              <details style={{ marginTop: '6px' }}>
                <summary style={{ cursor: 'pointer', fontSize: '12px' }}>Details</summary>
                <code style={{ display: 'block', marginTop: '4px', fontSize: '12px' }}>
                  {errorDetail}
                </code>
              </details>
            )}
          </div>
        </div>
      )}

      {step === 'find' && (
        <div className="backup-wizard-body" data-testid="restore-step-find">
          <strong>Step 1 — Where is your backup saved?</strong>

          {destinations.length > 0 && (
            <div className="backup-restore-option-list">
              <p className="backup-card-subtitle">Saved backup locations:</p>
              {destinations.map((dest) => {
                const st = statusByDestId.get(dest.id)
                const sim = isSimulatedDriveDestination(dest, googleDriveAuth)
                return (
                  <button
                    key={dest.id}
                    type="button"
                    className="backup-choice-card"
                    data-testid={`restore-pick-dest-${dest.id}`}
                    onClick={() => handleSelectSavedDestination(dest)}
                  >
                    {dest.kind === 'google_drive' ? (
                      <Cloud size={20} aria-hidden="true" />
                    ) : (
                      <HardDrive size={20} aria-hidden="true" />
                    )}
                    <span className="backup-choice-card-title">
                      {getDestinationFriendlyLabel(dest, st, sim)}
                    </span>
                    <span className="backup-choice-card-desc">
                      {dest.lastVerifiedAtMs
                        ? `Last verified ${formatTimestamp(dest.lastVerifiedAtMs)}`
                        : 'No verified backup recorded yet'}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          <div className="backup-destination-cards">
            <button
              type="button"
              className="backup-choice-card"
              data-testid="restore-source-google-drive"
              onClick={() => {
                clearError()
                resetSourceVerificationState()
                setSourceKind('google_drive')
                setRepoDir('')
                setSourceLabel(
                  googleDriveAuth?.isSimulated ? 'Google Drive (Simulated)' : 'Google Drive'
                )
                setStep('connect')
              }}
            >
              <Cloud size={20} aria-hidden="true" />
              <span className="backup-choice-card-title">
                Google Drive
                {googleDriveAuth?.isSimulated && (
                  <span
                    className="badge badge-warning"
                    style={{ marginLeft: '6px', fontSize: '11px' }}
                  >
                    Simulated
                  </span>
                )}
              </span>
              <span className="backup-choice-card-desc">
                {googleDriveAuth?.isSimulated
                  ? 'Restore from your local simulated Google Drive sandbox.'
                  : testModeEnabled
                    ? 'Disabled in TEST MODE — choose a local backup folder instead.'
                    : 'Find an encrypted backup in your Google account.'}
              </span>
            </button>

            <button
              type="button"
              className="backup-choice-card"
              data-testid="restore-source-usb"
              onClick={() => {
                clearError()
                resetSourceVerificationState()
                setSourceKind('local_fs')
                void refreshUsbDrives()
                setStep('connect')
              }}
            >
              <HardDrive size={20} aria-hidden="true" />
              <span className="backup-choice-card-title">USB drive</span>
              <span className="backup-choice-card-desc">
                Look for a backup on an external or removable drive.
              </span>
            </button>

            <button
              type="button"
              className="backup-choice-card"
              data-testid="restore-source-folder"
              onClick={() => void handleBrowseLocalBackup()}
            >
              <FolderOpen size={20} aria-hidden="true" />
              <span className="backup-choice-card-title">Another folder</span>
              <span className="backup-choice-card-desc">
                Browse for a backup folder on this computer or your home network.
              </span>
            </button>
          </div>
        </div>
      )}

      {step === 'connect' && (
        <div className="backup-wizard-body" data-testid="restore-step-connect">
          <strong>Step 2 — Connect to your backup location</strong>

          {sourceKind === 'google_drive' ? (
            <>
              {testModeEnabled && !googleDriveAuth?.isSimulated ? (
                <div className="notice backup-callout backup-callout-warning" role="note">
                  <AlertTriangle size={18} aria-hidden="true" />
                  <span>
                    Real Google Drive accounts are disabled in TEST MODE. Choose a USB drive or
                    local backup folder inside the test sandbox.
                  </span>
                </div>
              ) : !testModeEnabled &&
                !googleDriveAuth?.isSimulated &&
                googleDriveAuth?.isConfigured === false ? (
                <div
                  className="notice backup-callout"
                  role="note"
                  data-testid="restore-gdrive-unconfigured-notice"
                >
                  <AlertTriangle size={18} aria-hidden="true" />
                  <span>
                    Google Drive sign-in is not set up in this copy of Personal Vault. Choose a USB
                    drive or another folder instead.
                  </span>
                </div>
              ) : googleDriveAuth?.status !== 'connected' ? (
                <div className="backup-callout" style={{ justifyContent: 'space-between' }}>
                  <span>
                    {googleDriveAuth?.status === 'expired'
                      ? 'Your Google Drive sign-in expired. Reconnect to view your backups.'
                      : isSimDrive
                        ? 'Connect Simulated Google Drive to view your sandbox backups.'
                        : 'Sign in to Google Drive to view your backups.'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="restore-gdrive-connect-btn"
                    onClick={() => void onConnectGoogleDrive()}
                  >
                    {googleDriveAuth?.status === 'expired'
                      ? isSimDrive
                        ? 'Reconnect Simulated Drive'
                        : 'Reconnect Google Drive'
                      : isSimDrive
                        ? 'Connect Simulated Google Drive'
                        : 'Connect Google Drive'}
                  </button>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div className="backup-callout backup-callout-success">
                    <CheckCircle2 size={16} aria-hidden="true" />
                    <span>
                      {isSimDrive
                        ? 'Connected to Simulated Google Drive (local sandbox).'
                        : `Connected as ${googleDriveAuth.accountEmail ?? 'Google Account'}.`}
                    </span>
                  </div>
                  <label className="backup-key-field">
                    <span>Backup folder</span>
                    <select
                      data-testid="restore-drive-folder-select"
                      value={driveFolderId}
                      onChange={(e) => {
                        const id = e.target.value
                        if (id !== driveFolderId) {
                          clearError()
                          resetSourceVerificationState()
                        }
                        setDriveFolderId(id)
                        const f = driveFolders.find((item) => item.id === id)
                        if (f) {
                          setDriveFolderName(f.name)
                          setSourceLabel(
                            isSimDrive
                              ? `Google Drive (Simulated) · ${f.name}`
                              : `Google Drive · ${f.name}`
                          )
                        }
                      }}
                    >
                      {driveFolders.length === 0 && (
                        <option value={driveFolderId || ''}>
                          {driveFolderName || 'No backup folders found'}
                        </option>
                      )}
                      {driveFolders.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {usbDrives.length > 0 && (
                <div>
                  <p className="backup-card-subtitle">Connected USB drives:</p>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
                    {usbDrives.map((drv) => (
                      <button
                        key={drv.driveLetter}
                        type="button"
                        className={`btn btn-sm ${repoDir === drv.suggestedFolderPath ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => {
                          if (drv.suggestedFolderPath !== repoDir) {
                            clearError()
                            resetSourceVerificationState()
                          }
                          setRepoDir(drv.suggestedFolderPath)
                          setSourceLabel(`${drv.friendlyName} · Personal Vault Backup`)
                        }}
                      >
                        {drv.friendlyName}
                        {drv.availableBytes !== null
                          ? ` (${formatStorageSize(drv.availableBytes)} free)`
                          : ''}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="backup-field-row" style={{ alignItems: 'flex-end' }}>
                <label className="backup-key-field" style={{ flex: 1 }}>
                  <span>Backup folder</span>
                  <input
                    type="text"
                    data-testid="restore-local-dir-input"
                    value={repoDir}
                    onChange={(e) => {
                      if (e.target.value !== repoDir) {
                        clearError()
                        resetSourceVerificationState()
                      }
                      setRepoDir(e.target.value)
                    }}
                    placeholder="Choose the folder that holds your backup"
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleBrowseLocalBackup()}
                >
                  <FolderOpen size={14} aria-hidden="true" /> Browse…
                </button>
              </div>
            </div>
          )}

          <div className="backup-wizard-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setStep('find')}>
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="restore-find-points-btn"
              disabled={
                loadingList ||
                (sourceKind === 'google_drive'
                  ? googleDriveAuth?.status !== 'connected' || !driveFolderId
                  : !repoDir.trim())
              }
              onClick={async () => {
                const ok = await loadRecoveryPoints()
                if (ok && isMountedRef.current) setStep('pick_point')
              }}
            >
              {loadingList ? (
                <>
                  <Loader2 size={14} className="spin" aria-hidden="true" /> Finding backups…
                </>
              ) : (
                <>
                  Find backups <ArrowRight size={14} aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {step === 'pick_point' && (
        <div className="backup-wizard-body" data-testid="restore-step-pick-point">
          <strong>Step 3 — Choose a recovery point</strong>
          {recoveryPoints.length === 0 ? (
            <div className="notice backup-callout backup-callout-warning">
              <AlertTriangle size={18} aria-hidden="true" />
              <span>
                No backups were found in this location. Check that you selected the right folder or
                reconnect your drive.
              </span>
            </div>
          ) : (
            <div
              className="backup-recovery-point-list"
              role="radiogroup"
              aria-label="Available backups"
            >
              {recoveryPoints.map((rp) => {
                const isSelected = rp.snapshotId === selectedSnapshotId
                return (
                  <label
                    key={rp.snapshotId}
                    className={`backup-choice-card${isSelected ? ' is-selected' : ''}`}
                    style={{
                      cursor: 'pointer',
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: '10px'
                    }}
                  >
                    <input
                      type="radio"
                      name="guided-restore-point"
                      checked={isSelected}
                      onChange={() => {
                        setSelectedSnapshotId(rp.snapshotId)
                        setKeyCheckState('not_checked')
                        setKeyCheckResult(null)
                      }}
                    />
                    <div style={{ flex: 1 }}>
                      <strong style={{ display: 'block' }}>{getRecoveryPointHeadline(rp)}</strong>
                      <span className="backup-choice-card-desc">
                        {getSnapshotCountLabel(rp)}
                        {rp.totalLogicalBytes !== null
                          ? ` · ${formatStorageSize(rp.totalLogicalBytes)}`
                          : ''}
                      </span>
                    </div>
                    {!rp.isComplete && (
                      <span className="backup-status-pill backup-status-pill-warn">Incomplete</span>
                    )}
                  </label>
                )
              })}
            </div>
          )}

          <div className="backup-wizard-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setStep('connect')}>
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void loadRecoveryPoints()}
              disabled={loadingList}
            >
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="restore-continue-to-key-btn"
              disabled={!selectedPoint || !selectedPoint.isComplete}
              onClick={() => {
                clearError()
                setStep('key')
              }}
            >
              Continue <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {step === 'key' && (
        <div className="backup-wizard-body" data-testid="restore-step-key">
          <strong>Step 4 — Unlock your backup</strong>
          <p className="backup-card-subtitle">
            If this backup is protected with a recovery key, enter it below. Personal Vault checks
            your key before starting the restore.
          </p>

          <label className="backup-key-field">
            <span>
              <KeyRound
                size={14}
                aria-hidden="true"
                style={{ marginRight: '6px', verticalAlign: 'text-bottom' }}
              />
              Recovery key (leave blank only if unencrypted)
            </span>
            <input
              type="password"
              autoComplete="current-password"
              data-testid="guided-restore-key-input"
              value={recoverySecret}
              onChange={(e) => {
                invalidatePendingKeyCheck()
                setRecoverySecret(e.target.value)
                setKeyCheckState('not_checked')
                setKeyCheckResult(null)
                clearError()
              }}
              placeholder="PVK-XXXX-XXXX-XXXX-XXXX-XXXX"
            />
          </label>

          {keyCheckState === 'not_checked' && recoverySecret.trim() && (
            <div
              className="backup-step-status backup-step-status-neutral"
              data-testid="guided-restore-key-status"
            >
              Key entered — not checked yet
            </div>
          )}
          {keyCheckState === 'checking' && (
            <div
              className="backup-step-status backup-step-status-neutral"
              data-testid="guided-restore-key-status"
            >
              <Loader2 size={13} className="spin" aria-hidden="true" /> Checking your key…
            </div>
          )}
          {keyCheckState === 'verified' && (
            <div
              className="backup-step-status backup-step-status-done"
              data-testid="guided-restore-key-status"
            >
              <CheckCircle2 size={13} aria-hidden="true" /> Key verified
              {keyCheckResult?.vaultCopyCount !== null &&
              keyCheckResult?.vaultCopyCount !== undefined
                ? ` — ${formatCount(keyCheckResult.vaultCopyCount, 'file')} ready to restore`
                : ''}
            </div>
          )}
          {keyCheckState === 'failed' && (
            <div
              className="backup-step-status backup-step-status-error"
              data-testid="guided-restore-key-status"
            >
              <XCircle size={13} aria-hidden="true" /> Key could not unlock this backup
            </div>
          )}

          <div className="backup-wizard-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                invalidatePendingKeyCheck()
                setKeyCheckState('not_checked')
                setKeyCheckResult(null)
                setStep('pick_point')
              }}
            >
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="guided-restore-check-key-btn"
              disabled={keyCheckState === 'checking'}
              onClick={async () => {
                const ok = await handleCheckKey()
                if (ok) setStep('location')
              }}
            >
              {keyCheckState === 'checking' ? 'Checking…' : 'Check key & continue'}
            </button>
          </div>
        </div>
      )}

      {step === 'location' && (
        <div className="backup-wizard-body" data-testid="restore-step-location">
          <strong>Step 5 — Choose where to save the restored copy</strong>
          <p className="backup-card-subtitle">
            Personal Vault always restores to a brand-new folder so your current library and
            original files are never touched.
          </p>

          <label className="backup-key-confirm-check">
            <input
              type="radio"
              name="restore-target-mode"
              checked={useDefaultLocation}
              onChange={() => setUseDefaultLocation(true)}
            />
            <span>Use a safe new folder chosen automatically by Personal Vault (Recommended)</span>
          </label>
          <label className="backup-key-confirm-check">
            <input
              type="radio"
              name="restore-target-mode"
              checked={!useDefaultLocation}
              onChange={() => setUseDefaultLocation(false)}
            />
            <span>Choose specific empty folders</span>
          </label>

          {!useDefaultLocation && (
            <div className="backup-form-grid">
              <div className="backup-field-row" style={{ alignItems: 'flex-end' }}>
                <label className="backup-key-field" style={{ flex: 1 }}>
                  <span>Restored profile folder (must be empty)</span>
                  <input
                    type="text"
                    data-testid="guided-restore-profile-input"
                    value={targetProfileDir}
                    onChange={(e) => setTargetProfileDir(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await window.api.selectBackupDirectory({
                      title: 'Choose empty folder for restored profile'
                    })
                    if (!r.canceled && r.directoryPath) setTargetProfileDir(r.directoryPath)
                  }}
                >
                  Browse…
                </button>
              </div>
              <div className="backup-field-row" style={{ alignItems: 'flex-end' }}>
                <label className="backup-key-field" style={{ flex: 1 }}>
                  <span>Restored vault folder (must be empty)</span>
                  <input
                    type="text"
                    data-testid="guided-restore-vault-input"
                    value={targetVaultDir}
                    onChange={(e) => setTargetVaultDir(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={async () => {
                    const r = await window.api.selectBackupDirectory({
                      title: 'Choose empty folder for restored files'
                    })
                    if (!r.canceled && r.directoryPath) setTargetVaultDir(r.directoryPath)
                  }}
                >
                  Browse…
                </button>
              </div>
            </div>
          )}

          <div className="backup-wizard-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setStep('key')}>
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="guided-restore-to-review-btn"
              disabled={
                !useDefaultLocation &&
                (!targetProfileDir.trim() ||
                  (((keyCheckResult?.vaultCopyCount ?? 0) > 0 ||
                    (selectedPoint?.vaultCopyCount ?? 0) > 0) &&
                    !targetVaultDir.trim()))
              }
              onClick={() => {
                clearError()
                setStep('review')
              }}
            >
              Review restore <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {step === 'review' && (
        <div className="backup-wizard-body" data-testid="restore-step-review">
          <strong>Step 6 — Review before restoring</strong>
          <div className="backup-summary-grid">
            <div className="backup-metric">
              <span className="backup-metric-label">Restoring from</span>
              <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                {sourceLabel || repoDir || driveFolderName || 'Selected backup'}
              </span>
            </div>
            <div className="backup-metric">
              <span className="backup-metric-label">Recovery point</span>
              <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                {selectedPoint ? getRecoveryPointHeadline(selectedPoint) : '—'}
              </span>
            </div>
            <div className="backup-metric">
              <span className="backup-metric-label">Files included</span>
              <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                {keyCheckResult?.vaultCopyCount !== null &&
                keyCheckResult?.vaultCopyCount !== undefined
                  ? formatCount(keyCheckResult.vaultCopyCount, 'file')
                  : selectedPoint
                    ? getSnapshotCountLabel(selectedPoint)
                    : '—'}
              </span>
            </div>
            <div className="backup-metric">
              <span className="backup-metric-label">Restore destination</span>
              <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                {useDefaultLocation ? 'New safe isolated folder' : targetProfileDir}
              </span>
            </div>
          </div>

          <div className="backup-wizard-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setStep('location')}>
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="guided-restore-start-btn"
              onClick={() => void handleRunRestore()}
            >
              Restore &amp; verify files
            </button>
          </div>
        </div>
      )}

      {step === 'restoring' && (
        <div className="backup-wizard-body" data-testid="restore-step-restoring" aria-live="polite">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Loader2 size={20} className="spin" aria-hidden="true" />
            <strong>{restoreProgress?.statusText ?? 'Restoring and verifying your files…'}</strong>
          </div>
          {restoreProgress && restoreProgress.totalCount && restoreProgress.totalCount > 0 && (
            <progress
              className="update-banner-progress-bar"
              aria-label="Restore progress"
              max={restoreProgress.totalCount}
              value={Math.min(restoreProgress.completedCount, restoreProgress.totalCount)}
            />
          )}
          <p className="backup-card-subtitle">
            Every restored file is checked against its recorded fingerprint before completion. Your
            current library and original files remain untouched.
          </p>
          {typeof window.api?.cancelRestore === 'function' && (
            <div className="backup-wizard-actions">
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="guided-restore-cancel-btn"
                disabled={isCancellingRestore}
                onClick={() => void handleCancelRestore()}
              >
                {isCancellingRestore ? 'Cancelling…' : 'Cancel restore'}
              </button>
            </div>
          )}
        </div>
      )}

      {step === 'done' && restoreResult && (
        <div className="backup-wizard-body" data-testid="restore-step-done">
          <div className="backup-callout backup-callout-success" role="status">
            <ShieldCheck size={20} aria-hidden="true" />
            <div>
              <strong>Your backup has been restored and verified.</strong>
              <p style={{ margin: '4px 0 0', fontSize: '13px' }}>
                {formatMediaBreakdown(
                  restoreResult.recoveredPhotoCount ?? 0,
                  restoreResult.recoveredVideoCount ?? 0,
                  restoreResult.recoveredDocumentCount ?? 0
                )}{' '}
                ready ({formatCount(restoreResult.verifiedFileCount, 'verified file')}). Your
                current library was not changed.
              </p>
            </div>
          </div>

          <div className="backup-summary-grid">
            <div className="backup-metric">
              <span className="backup-metric-label">Restored library folder</span>
              <span
                className="backup-metric-value"
                style={{ fontSize: '12.5px', wordBreak: 'break-all' }}
              >
                {restoreResult.restoredProfilePath}
              </span>
            </div>
            {restoreResult.restoredVaultPath && (
              <div className="backup-metric">
                <span className="backup-metric-label">Restored files folder</span>
                <span
                  className="backup-metric-value"
                  style={{ fontSize: '12.5px', wordBreak: 'break-all' }}
                >
                  {restoreResult.restoredVaultPath}
                </span>
              </div>
            )}
          </div>

          <div className="backup-wizard-actions">
            {typeof window.api?.showItemInFolder === 'function' && (
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="guided-restore-show-folder-btn"
                onClick={() => {
                  void window.api
                    .showItemInFolder({
                      filePath: restoreResult.restoredVaultPath || restoreResult.restoredProfilePath
                    })
                    .catch(setFormattedError)
                }}
              >
                <FolderOpen size={14} aria-hidden="true" /> Show in folder
              </button>
            )}
            {typeof window.api?.openRecoveredLibrary === 'function' && (
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="guided-restore-open-library-btn"
                onClick={() => {
                  void window.api
                    .openRecoveredLibrary({
                      restoredProfilePath: restoreResult.restoredProfilePath
                    })
                    .catch(setFormattedError)
                }}
              >
                Open restored library
              </button>
            )}
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      )}
    </article>
  )
}
