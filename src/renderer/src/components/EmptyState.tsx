import { FolderLock, HardDrive } from 'lucide-react'
import type { NavigationTab } from '../../../shared/validation/ipc-schemas'
import { ScanJobsPanel, type ScanJobsPanelProps } from './ScanJobsPanel'

export interface EmptyStateProps {
  readonly currentTab: NavigationTab
  readonly scanJobsProps?: ScanJobsPanelProps
  readonly queuedSearchMessage?: string | null
  readonly onOpenRestoreBackup?: () => void
}

export function EmptyState({
  currentTab,
  scanJobsProps,
  queuedSearchMessage,
  onOpenRestoreBackup
}: EmptyStateProps) {
  const isHome = currentTab === 'home'
  return (
    <section className="empty-state-container" aria-labelledby="empty-state-heading">
      <div className="empty-state-card">
        <div className="empty-icon-wrap" aria-hidden="true">
          <FolderLock size={24} />
        </div>
        <h2 id="empty-state-heading" className="empty-title">
          {currentTab === 'documents'
            ? 'No documents yet'
            : isHome
              ? 'Welcome to Personal Vault'
              : 'Add folders to your library'}
        </h2>
        <p className="empty-description">
          {currentTab === 'documents'
            ? 'Choose a folder with PDFs, receipts, or other documents.'
            : isHome
              ? 'Keep your photos, videos, and documents organized privately on this computer.'
              : 'Choose the folders with photos and documents you want to find in Personal Vault.'}
        </p>
        {(!scanJobsProps || (scanJobsProps.selectedRoots.length === 0 && !scanJobsProps.job)) && (
          <p className="empty-note">Your original files stay unchanged.</p>
        )}

        {scanJobsProps && (
          <div className="empty-state-scan-section">
            <ScanJobsPanel
              {...scanJobsProps}
              queuedSearchMessage={queuedSearchMessage}
              selectButtonLabel={
                currentTab === 'photos'
                  ? 'Add photos'
                  : currentTab === 'documents'
                    ? 'Choose folders'
                    : isHome
                      ? 'Add photos and documents'
                      : undefined
              }
            />
          </div>
        )}

        {isHome && onOpenRestoreBackup && (
          <div className="empty-state-restore-row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="home-empty-restore-btn"
              onClick={onOpenRestoreBackup}
            >
              <HardDrive size={14} aria-hidden="true" />
              <span>Restore from an existing backup</span>
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
