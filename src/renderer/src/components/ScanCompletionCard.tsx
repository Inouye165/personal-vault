import { AlertTriangle, CheckCircle2, FolderPlus, Layers } from 'lucide-react'
import type { ReactElement } from 'react'
import type { ScanJobProgress, VaultStatus } from '../../../shared/validation/ipc-schemas'
import type {
  ScanSearchPreparationState,
  SearchReadinessKind
} from '../hooks/useScanSearchPreparation'
import { SearchExceptionsHelp } from './SearchExceptionsHelpButton'

export interface ScanCompletionCardProps {
  readonly job: ScanJobProgress
  readonly vaultStatus: VaultStatus
  readonly searchPrep: ScanSearchPreparationState
  readonly onContinueToLibrary: () => void
  readonly onAddFolders: () => void
  readonly onDismiss?: () => void
}

function formatCount(n: number, singular: string, plural = `${singular}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : plural}`
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function statusPillClass(tone: 'neutral' | 'success' | 'warn' | 'error'): string {
  switch (tone) {
    case 'success':
      return 'backup-status-pill backup-status-pill-success'
    case 'warn':
      return 'backup-status-pill backup-status-pill-warn'
    case 'error':
      return 'backup-status-pill backup-status-pill-error'
    default:
      return 'backup-status-pill'
  }
}

function readinessPillClass(kind: SearchReadinessKind): string {
  switch (kind) {
    case 'ready':
    case 'empty':
      return 'backup-status-pill backup-status-pill-success'
    case 'partial':
    case 'stopped':
      return 'backup-status-pill backup-status-pill-warn'
    case 'failed':
      return 'backup-status-pill backup-status-pill-error'
    default:
      return 'backup-status-pill'
  }
}

const SKIP_REASON_LABELS: Readonly<Record<string, string>> = {
  unsupported_extension: 'Unsupported file types',
  hidden_or_system_entry: 'Hidden or system files',
  software_clutter_file: 'Software or build files',
  software_clutter_directory: 'Software or build folders',
  excluded_directory: 'Excluded folders',
  symbolic_link_or_junction: 'Shortcuts or links',
  non_regular_entry: 'Non-regular entries',
  outside_approved_root: 'Outside selected folders',
  test_environment_excluded: 'Isolated TEST MODE folder'
}

function formatSkipReasonLabel(reason: string): string {
  return SKIP_REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')
}

export function ScanCompletionCard({
  job,
  vaultStatus,
  searchPrep,
  onContinueToLibrary,
  onAddFolders,
  onDismiss
}: ScanCompletionCardProps): ReactElement {
  const hasErrors = job.errorCount > 0
  const totalForPercent = job.totalFilesToHash > 0 ? job.totalFilesToHash : job.discoveredCount
  const scanPercentage =
    totalForPercent > 0
      ? Math.min(100, Math.round((job.hashedCount / totalForPercent) * 100))
      : hasErrors
        ? 0
        : 100

  const verifiedItems =
    vaultStatus.sourceCount > 0 ? vaultStatus.itemCount : job.hashedCount || job.discoveredCount
  const verifiedFolders = vaultStatus.sourceCount > 0 ? vaultStatus.sourceCount : job.roots.length
  const isEmptyLibrary = verifiedItems === 0 && !hasErrors

  const summaryCountsText =
    vaultStatus.sourceCount > 0 &&
    job.roots.length < vaultStatus.sourceCount &&
    job.discoveredCount > 0
      ? `${formatCount(verifiedItems, 'item')} across ${formatCount(verifiedFolders, 'folder')} · ${formatCount(job.discoveredCount, 'item')} checked in latest scan`
      : `${formatCount(verifiedItems, 'item')} across ${formatCount(verifiedFolders, 'folder')}`

  const wantsPhotos = Boolean(searchPrep.plan?.options.photos)
  const wantsDocs = Boolean(searchPrep.plan?.options.documents)
  const skippedReasonEntries = job.skippedReasons
    ? Object.entries(job.skippedReasons).filter(([, count]) => count > 0)
    : []

  return (
    <section
      className="backup-card backup-summary-card scan-completion-card"
      data-testid="scan-completion-card"
      aria-labelledby="scan-completion-heading"
    >
      <div className="backup-card-header">
        <div className="backup-summary-status-block">
          <div
            className={`backup-summary-headline ${
              hasErrors || isEmptyLibrary
                ? 'backup-summary-headline-warn'
                : 'backup-summary-headline-success'
            }`}
          >
            {hasErrors || isEmptyLibrary ? (
              <AlertTriangle size={20} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={20} aria-hidden="true" />
            )}
            <h2 id="scan-completion-heading">
              {isEmptyLibrary
                ? 'No supported photos, videos, or documents were found'
                : 'Your library is ready to browse'}
            </h2>
            <span
              className={`backup-status-pill ${
                hasErrors || isEmptyLibrary
                  ? 'backup-status-pill-warn'
                  : 'backup-status-pill-success'
              }`}
              data-testid="scan-completion-status-pill"
            >
              {hasErrors
                ? 'Completed with errors'
                : isEmptyLibrary
                  ? 'No supported files'
                  : 'Ready'}
            </span>
          </div>
          <p className="backup-card-subtitle" data-testid="scan-completion-counts">
            {isEmptyLibrary
              ? 'Your original files stay unchanged. Choose another folder or explore Personal Vault.'
              : summaryCountsText}
          </p>
        </div>

        <div className="backup-summary-actions">
          {isEmptyLibrary ? (
            <>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="scan-add-folders-btn"
                onClick={onAddFolders}
              >
                <FolderPlus size={16} aria-hidden="true" />
                <span>Choose another folder</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="scan-continue-to-library-btn"
                onClick={onContinueToLibrary}
              >
                <Layers size={16} aria-hidden="true" />
                <span>Explore Personal Vault</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="scan-continue-to-library-btn"
                onClick={onContinueToLibrary}
              >
                <Layers size={16} aria-hidden="true" />
                <span>Continue to library</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="scan-add-folders-btn"
                onClick={onAddFolders}
              >
                <FolderPlus size={16} aria-hidden="true" />
                <span>Add folders</span>
              </button>
            </>
          )}
          {onDismiss && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="scan-completion-dismiss-btn"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          )}
        </div>
      </div>

      {hasErrors && (
        <div className="backup-callout backup-callout-warning scan-problems-callout" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="scan-problems-content">
            <strong>Some files couldn’t be scanned</strong>
            <p>
              {job.errorMessage || `${job.errorCount} file(s) encountered errors during the scan.`}{' '}
              Healthy files are ready to browse.
            </p>
            <div
              className="scan-progress-bar"
              role="progressbar"
              aria-valuenow={scanPercentage}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Scan completion"
            >
              <div
                className="scan-progress-fill completed-with-errors"
                style={{ width: `${scanPercentage}%` }}
              />
            </div>
            {job.errors.length > 0 && (
              <ul className="errors-list">
                {job.errors.map((err, index) => (
                  <li key={`${err.path}-${index}`} className="error-item">
                    <span className="error-code">[{err.code}]</span>
                    <span className="error-path">{err.path}</span>
                    <span className="error-message">— {err.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <div
        className="backup-restore-step scan-completion-search-box"
        data-testid="scan-completion-search-status"
      >
        <div className="scan-completion-search-header">
          <div className="backup-restore-step-header">
            <span>Search readiness</span>
            {searchPrep.summary.hasRequestedSetup && (
              <span className={statusPillClass(searchPrep.summary.pillTone)}>
                {searchPrep.summary.pillLabel}
              </span>
            )}
          </div>
        </div>

        <p className="scan-completion-search-summary" role="status">
          {searchPrep.summary.headline}
        </p>

        {(wantsPhotos || wantsDocs) && (
          <div className="scan-completion-search-rows">
            {wantsPhotos && (
              <div className="scan-completion-search-row" data-testid="scan-readiness-photos">
                <div className="scan-completion-search-row-main">
                  <div className="scan-completion-search-row-title">
                    <strong>Photo search</strong>
                    <span className={readinessPillClass(searchPrep.photos.kind)}>
                      {searchPrep.photos.statusPill}
                    </span>
                  </div>
                  <div className="scan-completion-search-row-msg-line">
                    <p className="scan-completion-search-row-msg">{searchPrep.photos.message}</p>
                    {(searchPrep.photos.kind === 'partial' ||
                      searchPrep.photos.kind === 'failed') && (
                      <SearchExceptionsHelp
                        includeDocuments={false}
                        includePhotos
                        photoFallbackDetail={searchPrep.photos.detailError}
                        canRetryPhotos={searchPrep.photos.canRetry}
                        onRetryPhotos={searchPrep.retryPhotos}
                        testIdPrefix="scan-photo-exceptions"
                      />
                    )}
                  </div>
                  {searchPrep.photos.kind === 'downloading' && (
                    <progress
                      className="scan-prep-progress"
                      aria-label="Photo search download"
                      max={Math.max(1, searchPrep.photos.requiredBytes)}
                      value={searchPrep.photos.downloadedBytes}
                    />
                  )}
                  {searchPrep.photos.kind === 'preparing' && (
                    <progress
                      className="scan-prep-progress"
                      aria-label="Preparing photos for search"
                      max={
                        searchPrep.photos.totalPhotos > 0
                          ? searchPrep.photos.totalPhotos
                          : undefined
                      }
                      value={
                        searchPrep.photos.totalPhotos > 0
                          ? searchPrep.photos.processedPhotos
                          : undefined
                      }
                    />
                  )}
                </div>
                {searchPrep.photos.canRetry && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="scan-retry-photo-search-btn"
                    onClick={searchPrep.retryPhotos}
                  >
                    {searchPrep.photos.kind === 'stopped'
                      ? 'Resume photo search'
                      : 'Retry photo search'}
                  </button>
                )}
              </div>
            )}

            {wantsDocs && (
              <div className="scan-completion-search-row" data-testid="scan-readiness-documents">
                <div className="scan-completion-search-row-main">
                  <div className="scan-completion-search-row-title">
                    <strong>Document search</strong>
                    <span className={readinessPillClass(searchPrep.documents.kind)}>
                      {searchPrep.documents.statusPill}
                    </span>
                  </div>
                  <div className="scan-completion-search-row-msg-line">
                    <p className="scan-completion-search-row-msg">{searchPrep.documents.message}</p>
                    {(searchPrep.documents.kind === 'partial' ||
                      searchPrep.documents.kind === 'failed') && (
                      <SearchExceptionsHelp
                        includeDocuments
                        includePhotos={false}
                        docFallbackDetail={searchPrep.documents.detailError}
                        canRetryDocuments={searchPrep.documents.canRetry}
                        onRetryDocuments={searchPrep.retryDocuments}
                        testIdPrefix="scan-doc-exceptions"
                      />
                    )}
                  </div>
                  {searchPrep.documents.kind === 'preparing' && (
                    <progress
                      className="scan-prep-progress"
                      aria-label="Preparing documents for search"
                      max={searchPrep.documents.progressMax ?? undefined}
                      value={searchPrep.documents.progressValue ?? undefined}
                    />
                  )}
                </div>
                {searchPrep.documents.canRetry && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="scan-retry-doc-search-btn"
                    onClick={searchPrep.retryDocuments}
                  >
                    Retry document search
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <details className="scan-completion-details" data-testid="scan-completion-details">
        <summary>Details</summary>
        <div className="backup-details-drawer scan-completion-details-grid">
          <div className="scan-detail-item">
            <span className="backup-metric-label">Skipped files</span>
            <span className="backup-metric-value" data-testid="scan-details-skipped-count">
              {job.skippedCount.toLocaleString()}
            </span>
            {skippedReasonEntries.length > 0 && (
              <ul className="scan-skip-reasons-list" data-testid="scan-details-skip-reasons">
                {skippedReasonEntries.map(([reason, count]) => (
                  <li key={reason}>
                    {formatSkipReasonLabel(reason)}: {count.toLocaleString()}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="scan-detail-item">
            <span className="backup-metric-label">Scan metrics</span>
            <span className="backup-metric-value">
              {job.hashedCount.toLocaleString()} / {totalForPercent.toLocaleString()} verified
            </span>
            <span className="backup-metric-sub">
              {job.discoveredCount.toLocaleString()} discovered · {formatBytes(job.hashedBytes)}{' '}
              hashed · {job.errorCount.toLocaleString()} errors
            </span>
          </div>

          <div className="scan-detail-item">
            <span className="backup-metric-label">Folders scanned</span>
            <ul className="scan-skip-reasons-list">
              {job.roots.map((root) => (
                <li key={root}>
                  <code>{root}</code>
                </li>
              ))}
            </ul>
          </div>

          {(searchPrep.photos.detailError || searchPrep.documents.detailError) && (
            <div className="scan-detail-item">
              <span className="backup-metric-label">Search diagnostics</span>
              {searchPrep.photos.detailError && (
                <span className="backup-metric-sub">Photos: {searchPrep.photos.detailError}</span>
              )}
              {searchPrep.documents.detailError && (
                <span className="backup-metric-sub">
                  Documents: {searchPrep.documents.detailError}
                </span>
              )}
            </div>
          )}
        </div>
      </details>
    </section>
  )
}
