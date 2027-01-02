import type { UpdateStateDto } from '../../../shared/validation/update-ipc-schemas'

export interface UpdateBannerProps {
  readonly state: UpdateStateDto | null
  readonly onInstallNow: () => void
  readonly onDefer: () => void
  readonly onCheckForUpdates: () => void
  readonly onDismissError: () => void
}

function describeActiveJobs(state: UpdateStateDto): string {
  const {
    vaultImportActive,
    backupActive,
    restoreActive,
    recoveryActive,
    verificationActive,
    exportActive
  } = state.activeJobs
  const labels: string[] = []
  if (restoreActive) labels.push('restore')
  if (recoveryActive) labels.push('library recovery')
  if (backupActive) labels.push('backup')
  if (vaultImportActive) labels.push('vault import')
  if (verificationActive) labels.push('backup check')
  if (exportActive) labels.push('export')
  if (labels.length === 0) return 'active background job'
  if (labels.length === 1) return labels[0]!
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`
}

export function UpdateBanner({
  state,
  onInstallNow,
  onDefer,
  onCheckForUpdates,
  onDismissError
}: UpdateBannerProps) {
  if (
    !state ||
    state.phase === 'idle' ||
    state.phase === 'checking' ||
    state.phase === 'up_to_date' ||
    state.phase === 'deferred'
  ) {
    return null
  }

  if (state.phase === 'available') {
    return (
      <section
        className="update-banner update-banner-available"
        data-testid="update-banner"
        role="status"
        aria-label="Application update"
      >
        <div className="update-banner-body">
          <strong>Update available — Personal Vault {state.availableVersion}</strong>
          <p className="update-banner-detail">
            Choose Update now to download and install. Personal Vault will close and reopen
            automatically after any active vault imports, backups, or restores finish. Choose Later
            to keep working.
          </p>
        </div>
        <div className="update-banner-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="update-now-btn"
            onClick={onInstallNow}
          >
            Update now
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="update-later-btn"
            onClick={onDefer}
          >
            Later
          </button>
        </div>
      </section>
    )
  }

  if (state.phase === 'downloading') {
    const percent = Math.round(state.downloadProgress?.percent ?? 0)
    return (
      <section
        className="update-banner update-banner-progress"
        data-testid="update-banner"
        role="status"
        aria-label="Application update"
      >
        <div className="update-banner-body">
          <strong>
            Downloading Personal Vault {state.availableVersion ?? ''}… {percent}%
          </strong>
          <progress
            className="update-banner-progress-bar"
            aria-label="Update download progress"
            max={100}
            value={state.downloadProgress?.percent ?? 0}
          />
          <p className="update-banner-detail">
            Personal Vault will close and reopen automatically after the download and any active
            vault imports, backups, or restores finish.
          </p>
        </div>
      </section>
    )
  }

  if (state.phase === 'waiting_for_jobs') {
    const activeLabel = describeActiveJobs(state)
    const onlyRestore =
      Boolean(state.activeJobs.restoreActive) &&
      !state.activeJobs.backupActive &&
      !state.activeJobs.vaultImportActive &&
      !state.activeJobs.recoveryActive &&
      !state.activeJobs.verificationActive &&
      !state.activeJobs.exportActive
    const headline = onlyRestore
      ? 'Personal Vault is finishing your restore before installing the update.'
      : `Personal Vault is finishing your ${activeLabel} before installing the update.`
    return (
      <section
        className="update-banner update-banner-waiting"
        data-testid="update-banner"
        role="status"
        aria-label="Application update"
      >
        <div className="update-banner-body">
          <strong>{headline}</strong>
          <p className="update-banner-detail">
            Update {state.availableVersion ?? ''} has been downloaded and verified. Personal Vault
            will restart automatically once your {activeLabel} completes.
          </p>
        </div>
      </section>
    )
  }

  if (state.phase === 'installing') {
    return (
      <section
        className="update-banner update-banner-installing"
        data-testid="update-banner"
        role="status"
        aria-label="Application update"
      >
        <div className="update-banner-body">
          <strong>Installing Personal Vault {state.availableVersion ?? ''} and restarting…</strong>
        </div>
      </section>
    )
  }

  const requiresRestart = Boolean(state.requiresRestart)
  const errorHeading =
    state.failedStage === 'download'
      ? 'Update download failed'
      : state.failedStage === 'install'
        ? requiresRestart
          ? 'Please restart Personal Vault'
          : 'Update installation failed'
        : 'Update check failed'

  return (
    <section
      className="update-banner update-banner-error"
      data-testid="update-banner"
      role="alert"
      aria-label="Application update"
    >
      <div className="update-banner-body">
        <strong>{errorHeading}</strong>
        <p className="update-banner-detail">
          {requiresRestart
            ? (state.errorMessage ??
              'Personal Vault finished saving your work, but could not launch the installer automatically. Close and reopen Personal Vault to continue.')
            : `${state.errorMessage ?? 'Could not complete update.'} Your current version (${state.currentVersion}) is still ready to use.`}
        </p>
      </div>
      {!requiresRestart && (
        <div className="update-banner-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="update-retry-btn"
            onClick={state.availableVersion ? onInstallNow : onCheckForUpdates}
          >
            Retry
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="update-dismiss-btn"
            onClick={state.availableVersion ? onDefer : onDismissError}
          >
            {state.availableVersion ? 'Later' : 'Dismiss'}
          </button>
        </div>
      )}
    </section>
  )
}
