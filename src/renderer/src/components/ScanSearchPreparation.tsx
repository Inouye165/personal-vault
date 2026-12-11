import { useState, type ReactElement } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react'
import type { ScanSearchPreparationState } from '../hooks/useScanSearchPreparation'
import { SearchExceptionsHelp } from './SearchExceptionsHelpButton'

export interface CompactSearchPrepBannerProps {
  readonly searchPrep: ScanSearchPreparationState
  readonly onDismiss?: () => void
}

export function CompactSearchPrepBanner({
  searchPrep,
  onDismiss
}: CompactSearchPrepBannerProps): ReactElement | null {
  const { plan, photos, documents, summary } = searchPrep
  const [dismissedJobId, setDismissedJobId] = useState<number | null>(null)

  if (!plan || !summary.hasRequestedSetup) return null
  if (dismissedJobId === plan.jobId && !summary.isActive && !summary.needsAttention) {
    return null
  }

  const handleDismiss = () => {
    setDismissedJobId(plan.jobId)
    onDismiss?.()
  }

  const pillClass =
    summary.pillTone === 'success'
      ? 'backup-status-pill backup-status-pill-success'
      : summary.pillTone === 'warn'
        ? 'backup-status-pill backup-status-pill-warn'
        : summary.pillTone === 'error'
          ? 'backup-status-pill backup-status-pill-error'
          : 'backup-status-pill'

  const activePhotoStep =
    plan.options.photos && (photos.kind === 'downloading' || photos.kind === 'preparing')
      ? photos.message
      : null
  const activeDocStep =
    plan.options.documents && documents.kind === 'preparing' ? documents.message : null

  return (
    <section
      className="backup-restore-step compact-search-prep-banner"
      data-testid="compact-search-prep-banner"
      aria-label="Search preparation status"
    >
      <div className="compact-search-prep-row">
        <div className="compact-search-prep-main" role="status">
          {summary.isActive ? (
            <Loader2 size={15} className="spin" aria-hidden="true" />
          ) : summary.isComplete ? (
            <CheckCircle2 size={15} aria-hidden="true" />
          ) : (
            <AlertTriangle size={15} aria-hidden="true" />
          )}
          <span className={pillClass}>{summary.pillLabel}</span>
          <span className="compact-search-prep-text">{summary.headline}</span>
          {summary.needsAttention && !summary.isActive && (
            <SearchExceptionsHelp
              includeDocuments={
                Boolean(plan.options.documents) &&
                (documents.kind === 'partial' || documents.kind === 'failed')
              }
              includePhotos={
                Boolean(plan.options.photos) &&
                (photos.kind === 'partial' || photos.kind === 'failed')
              }
              docFallbackDetail={documents.detailError}
              photoFallbackDetail={photos.detailError}
              canRetryDocuments={documents.canRetry}
              canRetryPhotos={photos.canRetry}
              onRetryDocuments={searchPrep.retryDocuments}
              onRetryPhotos={searchPrep.retryPhotos}
              testIdPrefix="compact-search-exceptions"
            />
          )}
        </div>

        <div className="compact-search-prep-actions">
          {plan.options.photos && photos.canRetry && (
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              data-testid="compact-retry-photo-search-btn"
              onClick={searchPrep.retryPhotos}
            >
              Retry photo search
            </button>
          )}
          {plan.options.documents && documents.canRetry && (
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              data-testid="compact-retry-doc-search-btn"
              onClick={searchPrep.retryDocuments}
            >
              Retry document search
            </button>
          )}
          {!summary.isActive && (
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              data-testid="compact-search-prep-dismiss-btn"
              aria-label="Hide search status"
              onClick={handleDismiss}
            >
              <X size={14} aria-hidden="true" />
              <span>Dismiss</span>
            </button>
          )}
        </div>
      </div>

      {activePhotoStep && <p className="compact-search-prep-detail">{activePhotoStep}</p>}
      {activeDocStep && <p className="compact-search-prep-detail">{activeDocStep}</p>}

      {plan.options.documents &&
        documents.kind === 'ready' &&
        documents.verifiedSearchableCount !== null && (
          <p className="compact-search-prep-detail">Document search: {documents.message}</p>
        )}
    </section>
  )
}

export { CompactSearchPrepBanner as ScanSearchPreparation }
