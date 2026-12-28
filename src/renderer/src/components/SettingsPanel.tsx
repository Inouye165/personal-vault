import { useCallback, useEffect, useState, type ReactElement } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Images,
  Info,
  Moon,
  RotateCcw,
  Settings,
  Shield,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  Wrench
} from 'lucide-react'
import type {
  BackupDestinationRecordDto,
  BackupJobRecordDto,
  BackupSummaryDto
} from '../../../shared/validation/backup-ipc-schemas'
import type {
  ConnectedSourceSummary,
  TestModePreviewImportResponse
} from '../../../shared/validation/ipc-schemas'
import {
  STARTUP_PAGE_OPTIONS,
  type AppPreferencesState,
  type StartupPagePreference
} from '../hooks/useAppPreferences'
import type { FeatureReadinessState } from '../hooks/useFeatureReadiness'
import type { ThemeMode } from '../hooks/useTheme'
import { formatApproxSize, formatCount, statusKindLabel } from '../utils/feature-status'
import { SemanticIndexPanel } from './SemanticIndexPanel'
import { DocumentMaintenancePanel } from './DocumentMaintenancePanel'

export type SettingsCategory = 'general' | 'library' | 'search' | 'backup' | 'privacy' | 'advanced'

export interface SettingsPanelProps {
  readonly sourceCount: number
  readonly isTestMode?: boolean
  readonly preferences: AppPreferencesState
  readonly featureReadiness?: FeatureReadinessState
  readonly theme: ThemeMode
  readonly onSelectTheme: (theme: ThemeMode) => void
  readonly onOpenBackupRestore: () => void
  readonly onBrowseAllFiles: () => void
  readonly onOpenReviewDuplicates: () => void
  readonly onOpenReviewBursts: () => void
  readonly onAddFolder?: () => void
  readonly onSourcesChanged?: () => void
  readonly onOpenPeoplePets?: () => void
  readonly onRestoreHiddenMemories?: () => Promise<void>
}

interface SettingsBackupSnapshot {
  readonly summary: BackupSummaryDto | null
  readonly destinations: readonly BackupDestinationRecordDto[]
  readonly latestJob: BackupJobRecordDto | null
  readonly activeJob: BackupJobRecordDto | null
  readonly sourceCount: number
}

function formatPlainBackupError(
  raw: string | null | undefined,
  fallback: string
): { readonly message: string; readonly technicalDetail: string | null } {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) {
    return { message: fallback, technicalDetail: null }
  }
  const hasCode =
    /\([A-Z][A-Z0-9_]{2,}\)|\[[A-Z][A-Z0-9_]{2,}\]|\b(?:ENOSPC|EACCES|EPERM|ENOENT|EROFS|EIO|ENOTDIR|EBUSY|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND)\b/.test(
      trimmed
    )

  if (/\bENOSPC\b|no space left/i.test(trimmed)) {
    return {
      message: 'Your backup drive is full. Free up space or choose another drive.',
      technicalDetail: trimmed
    }
  }
  if (/\b(EACCES|EPERM)\b|permission denied|access denied/i.test(trimmed)) {
    return {
      message:
        "Personal Vault doesn't have permission to write to that backup folder. Choose another folder or check folder permissions.",
      technicalDetail: trimmed
    }
  }
  if (/\b(ENOENT|ENOTDIR)\b|no such file|does not exist|not found/i.test(trimmed)) {
    return {
      message:
        "That backup folder couldn't be found. Reconnect the drive or choose another backup location.",
      technicalDetail: trimmed
    }
  }
  if (/\bEROFS\b|read-only file system/i.test(trimmed)) {
    return {
      message: 'Your backup drive is read-only. Choose a writable drive or folder.',
      technicalDetail: trimmed
    }
  }
  if (/\b(ETIMEDOUT|ENOTFOUND|ECONNREFUSED|ECONNRESET)\b|network|fetch failed/i.test(trimmed)) {
    return {
      message: "Couldn't reach your backup destination. Check your connection and try again.",
      technicalDetail: trimmed
    }
  }

  const cleaned = trimmed
    .replace(/\s*\([A-Z][A-Z0-9_]{2,}\)/g, '')
    .replace(/\s*\[[A-Z][A-Z0-9_]{2,}\]/g, '')
    .trim()

  return {
    message: cleaned || fallback,
    technicalDetail: hasCode ? trimmed : null
  }
}

function describeBackupSnapshot(snap: SettingsBackupSnapshot): {
  readonly tone: 'neutral' | 'warning' | 'danger' | 'success'
  readonly headline: string
  readonly detail: string
  readonly technicalDetail: string | null
  readonly primaryActionLabel: string
  readonly showSecondaryOpenButton: boolean
} {
  const { summary, destinations, latestJob, activeJob, sourceCount } = snap
  if (activeJob) {
    return {
      tone: 'neutral',
      headline: 'Backup in progress',
      detail: `${activeJob.completedObjectCount} of ${activeJob.totalObjectCount} items verified so far.`,
      technicalDetail: null,
      primaryActionLabel: 'Open Backup & Restore',
      showSecondaryOpenButton: false
    }
  }
  if (
    latestJob &&
    (latestJob.status === 'failed' ||
      latestJob.status === 'interrupted' ||
      latestJob.status === 'cancelled')
  ) {
    const formattedErr = formatPlainBackupError(
      latestJob.errorMessage,
      'Your most recent backup did not finish. Open Backup & Restore to resume or check your destination.'
    )
    return {
      tone: 'danger',
      headline: 'Your backup needs attention',
      detail: formattedErr.message,
      technicalDetail: formattedErr.technicalDetail,
      primaryActionLabel: 'Fix backup',
      showSecondaryOpenButton: true
    }
  }
  if (
    latestJob &&
    (latestJob.status === 'paused' || latestJob.status === 'queued_destination_unavailable')
  ) {
    const formattedErr = formatPlainBackupError(
      latestJob.errorMessage,
      'Open Backup & Restore to resume or reconnect your backup destination.'
    )
    return {
      tone: 'warning',
      headline: latestJob.status === 'paused' ? 'Backup paused' : 'Backup waiting for destination',
      detail: formattedErr.message,
      technicalDetail: formattedErr.technicalDetail,
      primaryActionLabel: 'Review backup',
      showSecondaryOpenButton: true
    }
  }
  const enabledDests = destinations.filter((d) => d.isEnabled)
  if (enabledDests.length === 0) {
    return {
      tone: 'neutral',
      headline: 'Set up a backup',
      detail:
        'Choose a local folder, external drive, or Google Drive destination to keep an extra verified copy of your library.',
      technicalDetail: null,
      primaryActionLabel: 'Set up a backup',
      showSecondaryOpenButton: true
    }
  }
  if (!summary && sourceCount > 0) {
    return {
      tone: 'neutral',
      headline: 'Check backup status',
      detail: 'Open Backup & Restore to verify which library files are protected.',
      technicalDetail: null,
      primaryActionLabel: 'Open Backup & Restore',
      showSecondaryOpenButton: false
    }
  }
  if (summary && summary.catalogedFileCount > 0 && summary.vaultFileCount === 0) {
    return {
      tone: 'warning',
      headline: 'Set up a backup',
      detail:
        'Your original files stay unchanged and have not been copied into a managed vault or backed up yet.',
      technicalDetail: null,
      primaryActionLabel: 'Set up a backup',
      showSecondaryOpenButton: true
    }
  }
  if (summary && summary.excludedScannedOnlyCount > 0) {
    return {
      tone: 'warning',
      headline: 'New files are waiting for backup',
      detail: `${summary.vaultFileCount.toLocaleString()} in vault, ${summary.excludedScannedOnlyCount.toLocaleString()} not backed up yet.`,
      technicalDetail: null,
      primaryActionLabel: 'Review backup',
      showSecondaryOpenButton: true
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
      headline: `Last backed up ${formatted}`,
      detail: `Verified across ${formatCount(enabledDests.length, 'destination')}.`,
      technicalDetail: null,
      primaryActionLabel: 'Open Backup & Restore',
      showSecondaryOpenButton: false
    }
  }
  return {
    tone: 'warning',
    headline: 'Backup destination ready — verification needed',
    detail: 'Open Backup & Restore to run and verify your backup.',
    technicalDetail: null,
    primaryActionLabel: 'Review backup',
    showSecondaryOpenButton: true
  }
}

const CATEGORIES: readonly {
  readonly id: SettingsCategory
  readonly label: string
  readonly icon: ReactElement
}[] = [
  { id: 'general', label: 'General', icon: <Sliders size={16} aria-hidden="true" /> },
  {
    id: 'library',
    label: 'Photos and documents',
    icon: <FolderOpen size={16} aria-hidden="true" />
  },
  {
    id: 'search',
    label: 'Search and recognition',
    icon: <Sparkles size={16} aria-hidden="true" />
  },
  { id: 'backup', label: 'Backup and restore', icon: <HardDrive size={16} aria-hidden="true" /> },
  { id: 'privacy', label: 'Privacy', icon: <Shield size={16} aria-hidden="true" /> },
  { id: 'advanced', label: 'Advanced', icon: <Wrench size={16} aria-hidden="true" /> }
]

export function SettingsPanel({
  sourceCount,
  isTestMode = false,
  preferences,
  featureReadiness,
  theme,
  onSelectTheme,
  onOpenBackupRestore,
  onBrowseAllFiles,
  onOpenReviewDuplicates,
  onOpenReviewBursts,
  onAddFolder,
  onSourcesChanged,
  onOpenPeoplePets,
  onRestoreHiddenMemories
}: SettingsPanelProps): ReactElement {
  const [category, setCategory] = useState<SettingsCategory>('general')
  const [backupSnap, setBackupSnap] = useState<SettingsBackupSnapshot>({
    summary: null,
    destinations: [],
    latestJob: null,
    activeJob: null,
    sourceCount
  })
  const [sources, setSources] = useState<readonly ConnectedSourceSummary[]>([])
  const [confirmRemoveSourceId, setConfirmRemoveSourceId] = useState<number | null>(null)
  const [sourceFeedback, setSourceFeedback] = useState<string | null>(null)
  const [testPreview, setTestPreview] = useState<TestModePreviewImportResponse | null>(null)
  const [testBusy, setTestBusy] = useState(false)
  const [testError, setTestError] = useState<string | null>(null)
  const [restoringMemories, setRestoringMemories] = useState(false)
  const [memoriesRestoredNote, setMemoriesRestoredNote] = useState<string | null>(null)
  const [showAdvancedIndexPanel, setShowAdvancedIndexPanel] = useState(false)
  const [showAdvancedDocPanel, setShowAdvancedDocPanel] = useState(false)

  const loadSources = useCallback(async () => {
    if (typeof window.api?.listSources !== 'function') return
    try {
      const res = await window.api.listSources()
      setSources(res.sources)
    } catch {
      // ignore unavailable source listing
    }
  }, [])

  useEffect(() => {
    queueMicrotask(() => {
      void loadSources()
    })
  }, [loadSources, sourceCount])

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

  const handleRemoveSource = async (source: ConnectedSourceSummary) => {
    if (typeof window.api?.removeSource !== 'function') return
    setSourceFeedback(null)
    const res = await window.api.removeSource({ sourceId: source.id })
    setConfirmRemoveSourceId(null)
    if (res.success) {
      setSourceFeedback(
        `Removed "${source.folderName}" from Personal Vault. Your original files were not deleted.`
      )
      await loadSources()
      onSourcesChanged?.()
    } else {
      setSourceFeedback(res.error ?? 'Could not remove that folder right now.')
    }
  }

  const handleOpenTestSourcesFolder = async () => {
    if (typeof window.api?.openTestModeSourcesFolder !== 'function') return
    setTestError(null)
    const res = await window.api.openTestModeSourcesFolder()
    if (!res.ok) {
      setTestError(res.error ?? 'Could not open the test photos folder.')
    }
  }

  const handlePickTestFiles = async () => {
    if (typeof window.api?.previewTestModeExternalImport !== 'function') return
    setTestError(null)
    setTestBusy(true)
    try {
      const preview = await window.api.previewTestModeExternalImport()
      if (preview.cancelled) return
      if (preview.error) {
        setTestError(preview.error)
        return
      }
      setTestPreview(preview)
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Could not inspect that folder.')
    } finally {
      setTestBusy(false)
    }
  }

  const handleConfirmTestCopy = async () => {
    if (!testPreview?.sourcePath || typeof window.api?.copyTestModeExternalImport !== 'function') {
      return
    }
    setTestBusy(true)
    setTestError(null)
    try {
      const res = await window.api.copyTestModeExternalImport({
        sourcePath: testPreview.sourcePath,
        confirmed: true
      })
      if (!res.success || !res.destinationDir) {
        setTestError(res.error ?? 'Could not copy test files.')
        return
      }
      setTestPreview(null)
      setSourceFeedback(
        `Copied ${formatCount(res.copiedCount, 'file')} safely into the test folder (${formatCount(res.verifiedHashesCount, 'verified hash', 'verified hashes')}). Click Add folder to scan them.`
      )
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Could not copy test files.')
    } finally {
      setTestBusy(false)
    }
  }

  const backupState = describeBackupSnapshot({ ...backupSnap, sourceCount })

  return (
    <div className="settings-scroll">
      <section
        className="settings-panel settings-panel--categorized"
        data-testid="settings-panel"
        aria-labelledby="settings-heading"
      >
        <header className="settings-page-header">
          <div className="settings-title-row">
            <Settings size={22} aria-hidden="true" />
            <h2 id="settings-heading">Settings</h2>
          </div>
          <p className="settings-page-subtitle">
            Personalize your library, manage connected folders, control optional features, and
            protect your files with backups.
          </p>
        </header>

        <div className="settings-layout">
          <nav className="settings-category-nav" aria-label="Settings categories">
            {CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`settings-category-btn${category === cat.id ? ' is-active' : ''}`}
                data-testid={`settings-cat-${cat.id}`}
                aria-current={category === cat.id ? 'true' : undefined}
                onClick={() => setCategory(cat.id)}
              >
                {cat.icon}
                <span>{cat.label}</span>
              </button>
            ))}
          </nav>

          <div className="settings-category-content">
            {category === 'general' && (
              <>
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

                <article className="settings-card" aria-labelledby="settings-startup-heading">
                  <h3 id="settings-startup-heading" className="settings-card-title">
                    Startup
                  </h3>
                  <div className="settings-row">
                    <div className="settings-row-label">
                      <label htmlFor="settings-startup-page-select">
                        When Personal Vault opens
                      </label>
                      <p className="settings-row-help">
                        Choose the page you see first when opening Personal Vault.
                      </p>
                    </div>
                    <select
                      id="settings-startup-page-select"
                      data-testid="settings-startup-page-select"
                      className="settings-select"
                      value={preferences.startupPage}
                      onChange={(e) =>
                        preferences.setStartupPage(e.target.value as StartupPagePreference)
                      }
                    >
                      {STARTUP_PAGE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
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
                          Highlights photos from past years when capture dates are available.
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
                          Shows a compact row of recent documents when your library includes them.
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
                          Turn off to show only file icons and names for extra privacy.
                        </p>
                      </div>
                      <input
                        type="checkbox"
                        data-testid="settings-toggle-doc-previews"
                        checked={preferences.showDocumentPreviewsOnHome}
                        disabled={!preferences.showRecentDocumentsOnHome}
                        onChange={(e) =>
                          preferences.setShowDocumentPreviewsOnHome(e.target.checked)
                        }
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
                            .then(() => setMemoriesRestoredNote('Hidden memories restored.'))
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
                    Library tools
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
              </>
            )}

            {category === 'library' && (
              <>
                <article className="settings-card" aria-labelledby="settings-folders-heading">
                  <div className="settings-card-header">
                    <div>
                      <h3 id="settings-folders-heading" className="settings-card-title">
                        Connected folders
                      </h3>
                      <p className="settings-card-description">
                        Personal Vault reads these folders without altering or moving your original
                        files.
                      </p>
                    </div>
                    {onAddFolder && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="settings-add-folder-btn"
                        onClick={onAddFolder}
                      >
                        <FolderPlus size={15} aria-hidden="true" />
                        <span>Add folder</span>
                      </button>
                    )}
                  </div>

                  {sourceFeedback && (
                    <p className="settings-feedback-note" role="status">
                      {sourceFeedback}
                    </p>
                  )}

                  {sources.length === 0 ? (
                    <p className="settings-row-help">No folders are connected yet.</p>
                  ) : (
                    <ul className="settings-source-list">
                      {sources.map((src) => (
                        <li key={src.id} className="settings-source-row">
                          <div className="settings-source-info">
                            <strong>
                              {src.folderName}
                              {!src.isAvailable ? ' (offline)' : ''}
                            </strong>
                            <span title={src.rootPath}>{src.rootPath}</span>
                            <small>{formatCount(src.itemCount, 'item')}</small>
                          </div>
                          {confirmRemoveSourceId === src.id ? (
                            <div className="settings-inline-actions">
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                data-testid={`settings-confirm-remove-source-${src.id}`}
                                onClick={() => void handleRemoveSource(src)}
                              >
                                Remove from library
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setConfirmRemoveSourceId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-testid={`settings-remove-source-${src.id}`}
                              onClick={() => setConfirmRemoveSourceId(src.id)}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                              <span>Remove</span>
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="settings-row-help">
                    Removing a folder only removes its entries from Personal Vault — your original
                    files on disk are never deleted.
                  </p>
                </article>

                {isTestMode && (
                  <article
                    className="settings-card settings-card--test"
                    aria-labelledby="settings-test-files-heading"
                    data-testid="settings-test-files-card"
                  >
                    <h3 id="settings-test-files-heading" className="settings-card-title">
                      Test files (TEST MODE only)
                    </h3>
                    <p className="settings-card-description">
                      Bring copies of a prepared test folder safely into this isolated test
                      environment, or open the test photos folder directly.
                    </p>
                    <div className="settings-tools-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="settings-add-test-files-btn"
                        disabled={testBusy}
                        onClick={() => void handlePickTestFiles()}
                      >
                        Add test files
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        data-testid="settings-open-test-sources-btn"
                        onClick={() => void handleOpenTestSourcesFolder()}
                      >
                        Open test photos folder
                      </button>
                    </div>
                    {testError && (
                      <p className="settings-feedback-note text-error" role="alert">
                        {testError}
                      </p>
                    )}
                    {testPreview && (
                      <div className="onboarding-callout onboarding-callout--confirm">
                        <p>
                          <strong>Copy {testPreview.folderName} into this test environment?</strong>
                          <br />
                          {formatCount(testPreview.supportedCount, 'supported file')} (
                          {formatApproxSize(testPreview.totalBytes)}) will be copied and checked.
                          Originals stay untouched.
                        </p>
                        <div className="settings-inline-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={testBusy}
                            onClick={() => void handleConfirmTestCopy()}
                          >
                            Copy files
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setTestPreview(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                )}
              </>
            )}

            {category === 'search' && (
              <article className="settings-card" aria-labelledby="settings-features-heading">
                <h3 id="settings-features-heading" className="settings-card-title">
                  Search and recognition
                </h3>
                <p className="settings-card-description">
                  All optional helpers run privately on your computer. Your files stay local.
                </p>
                <div className="settings-feature-list">
                  {(featureReadiness?.featureList ?? []).map((feat) => {
                    const isFailed =
                      feat.status === 'failed_action_required' ||
                      feat.status === 'temporarily_unavailable'
                    const isBusy = feat.status === 'downloading' || feat.status === 'preparing'
                    return (
                      <div key={feat.id} className="settings-feature-row">
                        <div className="settings-feature-text">
                          <div className="settings-feature-title-row">
                            <strong>{feat.label}</strong>
                            <span className={`settings-status-tag is-${feat.status}`}>
                              {statusKindLabel(feat.status)}
                            </span>
                          </div>
                          <p className="settings-row-help">
                            {feat.progressLabel ??
                              (isFailed && feat.error
                                ? feat.error.userMessage
                                : feat.modelInstalled
                                  ? 'Ready on this computer.'
                                  : `One-time download: ${formatApproxSize(feat.requiredBytes)}.`)}
                          </p>
                          {isFailed && feat.error && (
                            <details className="settings-error-details">
                              <summary>Details</summary>
                              <code>{feat.error.technicalDetail}</code>
                            </details>
                          )}
                        </div>
                        <div className="settings-inline-actions">
                          {isFailed && featureReadiness && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => void featureReadiness.retryFeature(feat.id)}
                            >
                              Try again
                            </button>
                          )}
                          {feat.enabled ? (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={isBusy}
                              onClick={() => featureReadiness?.disableFeature(feat.id)}
                            >
                              Turn off
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={isBusy}
                              onClick={() => void featureReadiness?.enableFeature(feat.id)}
                            >
                              {feat.modelInstalled ? 'Turn on' : 'Set up'}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </article>
            )}

            {category === 'backup' && (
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
                      Keep an extra verified copy of your saved copies, library details, and tags,
                      or restore from an existing backup.
                    </p>
                  </div>
                </div>
                <div
                  className={`settings-backup-status settings-backup-status--${backupState.tone}`}
                  role={backupState.tone === 'danger' ? 'alert' : 'status'}
                >
                  {backupState.tone === 'success' ? (
                    <CheckCircle2 size={16} aria-hidden="true" />
                  ) : backupState.tone === 'danger' || backupState.tone === 'warning' ? (
                    <AlertTriangle size={16} aria-hidden="true" />
                  ) : (
                    <HardDrive size={16} aria-hidden="true" />
                  )}
                  <div style={{ flex: 1 }}>
                    <strong>{backupState.headline}</strong>
                    <p>{backupState.detail}</p>
                    {backupState.technicalDetail && (
                      <details className="settings-error-details">
                        <summary>Technical details</summary>
                        <code>{backupState.technicalDetail}</code>
                      </details>
                    )}
                    <div className="settings-inline-actions" style={{ marginTop: '10px' }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="settings-open-backup-btn"
                        onClick={onOpenBackupRestore}
                      >
                        {backupState.primaryActionLabel}
                      </button>
                      {backupState.showSecondaryOpenButton && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={onOpenBackupRestore}
                        >
                          Open Backup &amp; Restore
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            )}

            {category === 'privacy' && (
              <article className="settings-card" aria-labelledby="settings-privacy-heading">
                <h3 id="settings-privacy-heading" className="settings-card-title">
                  Privacy
                </h3>
                <div className="settings-privacy-box">
                  <Info size={18} aria-hidden="true" />
                  <p>
                    Your photos, videos, documents, search indexes, and People &amp; Pets profiles
                    stay on this computer. Personal Vault does not upload your library anywhere
                    unless you explicitly set up a cloud backup destination.
                  </p>
                </div>
                <div className="settings-tools-actions">
                  {onOpenPeoplePets && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={onOpenPeoplePets}
                    >
                      Manage hidden people &amp; pets
                    </button>
                  )}
                </div>
              </article>
            )}

            {category === 'advanced' && (
              <article className="settings-card" aria-labelledby="settings-advanced-heading">
                <h3 id="settings-advanced-heading" className="settings-card-title">
                  Advanced
                </h3>
                <p className="settings-card-description">
                  Technical model controls, offline folder imports, and detailed diagnostics.
                  Everyday users do not need to adjust these settings.
                </p>
                <div className="settings-tools-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="settings-open-semantic-index-btn"
                    onClick={() => setShowAdvancedIndexPanel((v) => !v)}
                  >
                    {showAdvancedIndexPanel
                      ? 'Hide photo model manager'
                      : 'Manage photo search models'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="settings-open-doc-maintenance-btn"
                    onClick={() => setShowAdvancedDocPanel((v) => !v)}
                  >
                    {showAdvancedDocPanel
                      ? 'Hide document maintenance'
                      : 'Manage document search & OCR models'}
                  </button>
                </div>
                {showAdvancedIndexPanel && (
                  <div className="settings-advanced-embed">
                    <SemanticIndexPanel onClose={() => setShowAdvancedIndexPanel(false)} />
                  </div>
                )}
                {showAdvancedDocPanel && (
                  <div className="settings-advanced-embed">
                    <DocumentMaintenancePanel onClose={() => setShowAdvancedDocPanel(false)} />
                  </div>
                )}
                <div className="settings-diagnostics-list">
                  <h4>Feature diagnostics</h4>
                  {(featureReadiness?.featureList ?? []).map((f) => (
                    <div key={f.id} className="settings-diagnostic-row">
                      <strong>{f.label}</strong>
                      <span>
                        status={f.status}, installed={String(f.modelInstalled)}, enabled=
                        {String(f.enabled)}
                      </span>
                      {f.error && <code>{f.error.technicalDetail}</code>}
                    </div>
                  ))}
                </div>
              </article>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
