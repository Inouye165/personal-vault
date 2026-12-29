import type { ReactElement } from 'react'
import { AlertTriangle, Loader2, Shield, ShieldCheck } from 'lucide-react'
import type { HomeBackupStatusDto } from '../../../../shared/validation/home-ipc-schemas'
import { stripPosixErrorCodeTags } from '../backup/backup-utils'

export interface HomeBackupStatusBarProps {
  readonly backupStatus: HomeBackupStatusDto
  readonly onOpenBackupRestore: () => void
}

export function HomeBackupStatusBar({
  backupStatus,
  onOpenBackupRestore
}: HomeBackupStatusBarProps): ReactElement {
  const {
    state,
    headline,
    detail,
    actionLabel,
    catalogedItemCount,
    verifiedVaultCopyCount,
    backedUpVaultCopyCount,
    unprotectedItemCount
  } = backupStatus

  const isPositive = state === 'protected'
  const isWarning =
    state === 'needs_attention' ||
    state === 'catalog_only_warning' ||
    state === 'partial_unprotected'

  const isCritical = state === 'needs_attention'
  const resolvedActionLabel =
    isCritical && (!actionLabel || actionLabel === 'Backup & Restore') ? 'Fix backup' : actionLabel

  return (
    <section
      className={`home-backup-bar home-backup-bar--${state}`}
      data-testid="home-backup-status-bar"
      data-status-state={state}
      role={isCritical ? 'alert' : undefined}
      aria-label="Backup status"
    >
      <div className="home-backup-bar-main">
        <div className="home-backup-icon" aria-hidden="true">
          {state === 'in_progress' ? (
            <Loader2 size={18} className="spin" />
          ) : isPositive ? (
            <ShieldCheck size={18} />
          ) : isWarning ? (
            <AlertTriangle size={18} />
          ) : (
            <Shield size={18} />
          )}
        </div>

        <div className="home-backup-text">
          <strong className="home-backup-headline">{headline}</strong>
          <p className="home-backup-detail">{stripPosixErrorCodeTags(detail)}</p>
          {catalogedItemCount > 0 && (
            <p className="home-backup-counts">
              <span>{catalogedItemCount} cataloged</span>
              <span> · {verifiedVaultCopyCount} in vault</span>
              <span> · {backedUpVaultCopyCount} backed up</span>
              {unprotectedItemCount > 0 && <span> · {unprotectedItemCount} unprotected</span>}
            </p>
          )}
        </div>
      </div>

      <button
        type="button"
        className={`btn btn-sm ${isWarning || state === 'not_configured' ? 'btn-primary' : 'btn-secondary'}`}
        data-testid="home-open-backup-btn"
        onClick={onOpenBackupRestore}
      >
        {resolvedActionLabel}
      </button>
    </section>
  )
}
