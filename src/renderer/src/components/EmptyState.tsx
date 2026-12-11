import { FolderLock } from 'lucide-react'
import type { NavigationTab } from '../../../shared/validation/ipc-schemas'
import { ScanJobsPanel, type ScanJobsPanelProps } from './ScanJobsPanel'

export interface EmptyStateProps {
  readonly currentTab: NavigationTab
  readonly scanJobsProps?: ScanJobsPanelProps
  readonly queuedSearchMessage?: string | null
}

export function EmptyState({ currentTab, scanJobsProps, queuedSearchMessage }: EmptyStateProps) {
  return (
    <section className="empty-state-container" aria-labelledby="empty-state-heading">
      <div className="empty-state-card">
        <div className="empty-icon-wrap" aria-hidden="true">
          <FolderLock size={24} />
        </div>
        <h2 id="empty-state-heading" className="empty-title">
          {currentTab === 'documents' ? 'No documents yet' : 'Add folders to your library'}
        </h2>
        <p className="empty-description">
          {currentTab === 'documents'
            ? 'Choose a folder with PDFs, receipts, or other documents.'
            : 'Choose the folders with photos and documents you want to find in Personal Vault.'}
        </p>
        {(!scanJobsProps || (scanJobsProps.selectedRoots.length === 0 && !scanJobsProps.job)) && (
          <p className="empty-note">Scanning leaves your original files as they are.</p>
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
                    : undefined
              }
            />
          </div>
        )}
      </div>
    </section>
  )
}
