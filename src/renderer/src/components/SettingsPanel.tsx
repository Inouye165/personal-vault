import { useEffect, useState, type ReactElement } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  FolderOpen,
  HardDrive,
  Images,
  Moon,
  RotateCcw,
  Settings,
  Sun
} from 'lucide-react'
import type {
  BackupDestinationRecordDto,
  BackupJobRecordDto,
  BackupSummaryDto
} from '../../../shared/validation/backup-ipc-schemas'
import {
  STARTUP_PAGE_OPTIONS,
  type AppPreferencesState,
  type StartupPagePreference
} from '../hooks/useAppPreferences'
import type { ThemeMode } from '../hooks/useTheme'

export interface SettingsPanelProps {
  readonly sourceCount: number
  readonly preferences: AppPreferencesState
  readonly theme: ThemeMode
  readonly onSelectTheme: (theme: ThemeMode) => void
  readonly onOpenBackupRestore: () => void
  readonly onBrowseAllFiles: () => void
  readonly onOpenReviewDuplicates: () => void
  readonly onOpenReviewBursts: () => void
  readonly onRestoreHiddenMemories?: () => Promise<void>
}

interface SettingsBackupSnapshot {
  readonly summary: BackupSummaryDto | null
  readonly destinations: readonly BackupDestinationRecordDto[]
  readonly latestJob: BackupJobRecordDto | null
  readonly activeJob: BackupJobRecordDto | null
  readonly sourceCount: number
}

function describeBackupSnapshot(snap: SettingsBackupSnapshot): {
  readonly tone: 'neutral' | 'warning' | 'danger' | 'success'
  readonly headline: string
  readonly detail: string
} {
  const { summary, destinations, latestJob, activeJob, sourceCount } = snap
  if (activeJob) {
    return {
      tone: 'neutral',
      headline: 'Backup in progress',
      detail: `${activeJob.completedObjectCount} of ${activeJob.totalObjectCount} items verified so far.`
    }
  }
  if (
    latestJob &&
    (latestJob.status === 'failed' ||
      latestJob.status === 'interrupted' ||
      latestJob.status === 'cancelled')
  ) {
    return {
      tone: 'danger',
      headline: 'Backup needs attention',
      detail:
        latestJob.errorMessage ??
        'Your most recent backup did not finish. Open Backup & Restore to resume or check your destination.'
    }
  }
  if (
    latestJob &&
    (latestJob.status === 'paused' || latestJob.status === 'queued_destination_unavailable')
  ) {
    return {
      tone: 'warning',
      headline: latestJob.status === 'paused' ? 'Backup paused' : 'Backup waiting for destination',
      detail:
        latestJob.errorMessage ??
        'Open Backup & Restore to resume or reconnect your backup destination.'
    }
  }
  const enabledDests = destinations.filter((d) => d.isEnabled)
  if (enabledDests.length === 0) {
    return {
      tone: 'neutral',
      headline: 'Set up backup',
      detail:
        'Choose a local folder, external drive, or Google Drive destination to keep an extra verified copy of your library.'
    }
  }
  if (!summary && sourceCount > 0) {
    return {
      tone: 'neutral',
      headline: 'Check backup status in Backup & Restore',
      detail: 'Open Backup & Restore to verify which library files are protected.'
    }
  }
  if (summary && summary.catalogedFileCount > 0 && summary.vaultFileCount === 0) {
    return {
      tone: 'warning',
      headline: 'Catalog only — vault copies not created yet',
      detail: `${summary.catalogedFileCount.toLocaleString()} cataloged item${summary.catalogedFileCount === 1 ? '' : 's'} remain outside managed vault copies.`
    }
  }
  if (summary && summary.excludedScannedOnlyCount > 0) {
    return {
      tone: 'warning',
      headline: 'Some library items are outside backup',
      detail: `${summary.vaultFileCount.toLocaleString()} in vault, ${summary.excludedScannedOnlyCount.toLocaleString()} cataloged item${summary.excludedScannedOnlyCount === 1 ? '' : 's'} still unprotected.`
    }
  }
  const latestVerified = enabledDests
    .map((d) => d.lastVerifiedAtMs)
    .filter((ms): ms is number => typeof ms === 'number')
    .sort((a, b) => b - a)[0]
  if (
    latestVerified &&
    summary &&
    summary.catalogedFileCount > 0 &&
    enabledDests.every((d) => d.lastVerifiedAtMs !== null)
  ) {
    const formatted = new Date(latestVerified).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric'
    })
    return {
      tone: 'success',
      headline: `Last backup ${formatted}`,
      detail: `Verified across ${enabledDests.length} destination${enabledDests.length === 1 ? '' : 's'}.`
    }
  }
  return {
    tone: 'warning',
    headline: 'Backup destination ready — verification needed',
    detail: 'Open Backup & Restore to run and verify your backup.'
  }
}

export function SettingsPanel({
  sourceCount,
  preferences,
  theme,
  onSelectTheme,
  onOpenBackupRestore,
  onBrowseAllFiles,
  onOpenReviewDuplicates,
  onOpenReviewBursts,
  onRestoreHiddenMemories
}: SettingsPanelProps): ReactElement {
  const [backupSnap, setBackupSnap] = useState<SettingsBackupSnapshot>({
    summary: null,
    destinations: [],
    latestJob: null,
    activeJob: null,
    sourceCount
  })
  const [restoringMemories, setRestoringMemories] = useState(false)
  const [memoriesRestoredNote, setMemoriesRestoredNote] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const api = window.api
    if (!api) return
    Promise.all([
      typeof api.getBackupSummary === 'function'
        ? api.getBackupSummary().catch(() => null)
        : Promise.resolve(null),
      typeof api.listBackupDestinations === 'function'
        ? api.listBackupDestinations({ enabledOnly: false }).catch(() => [])
        : Promise.resolve([]),
      typeof api.listBackupJobs === 'function'
        ? api.listBackupJobs({ limit: 1, offset: 0 }).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      typeof api.getActiveBackupJob === 'function'
        ? api.getActiveBackupJob().catch(() => null)
        : Promise.resolve(null)
    ])
      .then(([summary, destinations, jobsRes, activeJob]) => {
        if (cancelled) return
        setBackupSnap({
          summary,
          destinations,
          latestJob: jobsRes.items[0] ?? null,
          activeJob,
          sourceCount
        })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [sourceCount])

  const backupState = describeBackupSnapshot({ ...backupSnap, sourceCount })

  return (
    <div className="settings-scroll">
      <section
        className="settings-panel"
        data-testid="settings-panel"
        aria-labelledby="settings-heading"
      >
        <header className="settings-page-header">
          <div className="settings-title-row">
            <Settings size={22} aria-hidden="true" />
            <h2 id="settings-heading">Settings</h2>
          </div>
          <p className="settings-page-subtitle">
            Manage backups, choose how Personal Vault opens, and adjust appearance and Home
            preferences.
          </p>
        </header>

        <article
          className="settings-card settings-card--featured"
          data-testid="settings-backup-card"
          aria-labelledby="settings-backup-heading"
        >
          <div className="settings-card-header">
            <div>
              <h3 id="settings-backup-heading" className="settings-card-title">
                <HardDrive size={18} aria-hidden="true" />
                <span>Backup &amp; Restore</span>
              </h3>
              <p className="settings-card-description">
                Back up your vault files, catalog, and annotations or restore from an existing
                backup.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="settings-open-backup-btn"
              onClick={onOpenBackupRestore}
            >
              Open Backup &amp; Restore
            </button>
          </div>
          <div className={`settings-backup-status settings-backup-status--${backupState.tone}`}>
            {backupState.tone === 'success' ? (
              <CheckCircle2 size={16} aria-hidden="true" />
            ) : backupState.tone === 'danger' || backupState.tone === 'warning' ? (
              <AlertTriangle size={16} aria-hidden="true" />
            ) : (
              <HardDrive size={16} aria-hidden="true" />
            )}
            <div>
              <strong>{backupState.headline}</strong>
              <p>{backupState.detail}</p>
            </div>
          </div>
        </article>

        <article className="settings-card" aria-labelledby="settings-startup-heading">
          <h3 id="settings-startup-heading" className="settings-card-title">
            Startup
          </h3>
          <div className="settings-row">
            <div className="settings-row-label">
              <label htmlFor="settings-startup-page-select">When Personal Vault opens</label>
              <p className="settings-row-help">
                Choose the page you see first when opening Personal Vault. Recovery and setup steps
                still appear first when needed.
              </p>
            </div>
            <select
              id="settings-startup-page-select"
              data-testid="settings-startup-page-select"
              className="settings-select"
              value={preferences.startupPage}
              onChange={(e) => preferences.setStartupPage(e.target.value as StartupPagePreference)}
            >
              {STARTUP_PAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </article>

        <article className="settings-card" aria-labelledby="settings-appearance-heading">
          <h3 id="settings-appearance-heading" className="settings-card-title">
            Appearance
          </h3>
          <div className="settings-row">
            <div className="settings-row-label">
              <span>Theme</span>
              <p className="settings-row-help">
                Switch between Light and Dark themes for comfortable viewing.
              </p>
            </div>
            <div className="settings-theme-group" role="group" aria-label="Theme">
              <button
                type="button"
                className={`btn btn-sm ${theme === 'light' ? 'btn-primary' : 'btn-secondary'}`}
                data-testid="settings-theme-light-btn"
                aria-pressed={theme === 'light'}
                onClick={() => onSelectTheme('light')}
              >
                <Sun size={14} aria-hidden="true" />
                <span>Light</span>
              </button>
              <button
                type="button"
                className={`btn btn-sm ${theme === 'dark' ? 'btn-primary' : 'btn-secondary'}`}
                data-testid="settings-theme-dark-btn"
                aria-pressed={theme === 'dark'}
                onClick={() => onSelectTheme('dark')}
              >
                <Moon size={14} aria-hidden="true" />
                <span>Dark</span>
              </button>
            </div>
          </div>
        </article>

        <article className="settings-card" aria-labelledby="settings-home-heading">
          <h3 id="settings-home-heading" className="settings-card-title">
            Home page
          </h3>
          <div className="settings-toggle-list">
            <label className="settings-toggle-row">
              <div>
                <strong>Show Memories on Home</strong>
                <p className="settings-row-help">
                  Highlights photos from this day or past years using verified capture dates.
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="settings-toggle-memories"
                checked={preferences.showMemoriesOnHome}
                onChange={(e) => preferences.setShowMemoriesOnHome(e.target.checked)}
              />
            </label>

            <label className="settings-toggle-row">
              <div>
                <strong>Show Recent Documents on Home</strong>
                <p className="settings-row-help">
                  Shows a compact row of recently added documents when your library includes
                  documents.
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="settings-toggle-recent-docs"
                checked={preferences.showRecentDocumentsOnHome}
                onChange={(e) => preferences.setShowRecentDocumentsOnHome(e.target.checked)}
              />
            </label>

            <label className="settings-toggle-row">
              <div>
                <strong>Show document previews on Home</strong>
                <p className="settings-row-help">
                  Turn off to show only file-type icons and filenames on Home for extra privacy.
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="settings-toggle-doc-previews"
                checked={preferences.showDocumentPreviewsOnHome}
                disabled={!preferences.showRecentDocumentsOnHome}
                onChange={(e) => preferences.setShowDocumentPreviewsOnHome(e.target.checked)}
              />
            </label>
          </div>

          <div className="settings-inline-actions">
            {onRestoreHiddenMemories && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="settings-restore-memories-btn"
                disabled={restoringMemories}
                onClick={() => {
                  setRestoringMemories(true)
                  setMemoriesRestoredNote(null)
                  void onRestoreHiddenMemories()
                    .then(() => {
                      setMemoriesRestoredNote('Hidden memories have been restored.')
                    })
                    .finally(() => setRestoringMemories(false))
                }}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Show hidden memories</span>
              </button>
            )}

            {preferences.dismissedSuggestions.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="settings-restore-suggestions-btn"
                onClick={preferences.restoreDismissedSuggestions}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Show dismissed suggestions</span>
              </button>
            )}
          </div>
          {memoriesRestoredNote && (
            <p className="settings-feedback-note" role="status">
              {memoriesRestoredNote}
            </p>
          )}
        </article>

        <article className="settings-card" aria-labelledby="settings-library-tools-heading">
          <h3 id="settings-library-tools-heading" className="settings-card-title">
            Library &amp; cleanup tools
          </h3>
          <div className="settings-tools-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="settings-browse-all-btn"
              onClick={onBrowseAllFiles}
            >
              <FolderOpen size={15} aria-hidden="true" />
              <span>Browse all files</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="settings-review-duplicates-btn"
              disabled={sourceCount === 0}
              onClick={onOpenReviewDuplicates}
            >
              <Copy size={15} aria-hidden="true" />
              <span>Review exact duplicates</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="settings-review-bursts-btn"
              disabled={sourceCount === 0}
              onClick={onOpenReviewBursts}
            >
              <Images size={15} aria-hidden="true" />
              <span>Review bursts and similar photos</span>
            </button>
          </div>
        </article>
      </section>
    </div>
  )
}
