import type { ReactElement } from 'react'
import { AlertCircle, ArrowRight, CheckCircle2, FolderOpen, Info } from 'lucide-react'
import type { ScanJobProgress } from '../../../../shared/validation/ipc-schemas'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import { formatCount, joinReadableList } from '../../utils/feature-status'
import { formatOnboardingSkipReason } from './onboarding-copy'
import type { LibraryMediaCounts } from './PreparingLibraryStep'

export interface SetupCompleteStepProps {
  readonly counts: LibraryMediaCounts
  readonly featureReadiness: FeatureReadinessState
  readonly scanJob?: ScanJobProgress | null
  readonly onExplore: () => void
  readonly onRetryFailed: () => void
  readonly onChooseAnotherFolder?: () => void
}

export function SetupCompleteStep({
  counts,
  featureReadiness,
  scanJob,
  onExplore,
  onRetryFailed,
  onChooseAnotherFolder
}: SetupCompleteStepProps): ReactElement {
  const totalSupported = counts.photos + counts.videos + counts.documents
  const isEmpty = totalSupported === 0

  const parts: string[] = []
  if (counts.photos > 0) parts.push(formatCount(counts.photos, 'photo'))
  if (counts.videos > 0) parts.push(formatCount(counts.videos, 'video'))
  if (counts.documents > 0) parts.push(formatCount(counts.documents, 'document'))

  const summary = isEmpty
    ? 'No supported photos, videos, or documents were found in that folder.'
    : `${joinReadableList(parts)} are ready to browse.`

  const skippedCount = scanJob?.skippedCount ?? 0
  const skippedReasonEntries = scanJob?.skippedReasons
    ? Object.entries(scanJob.skippedReasons).filter(([, count]) => count > 0)
    : []

  const activeFeatures = featureReadiness.featureList.filter(
    (f) => f.enabled && (f.status === 'downloading' || f.status === 'preparing')
  )
  const failedFeatures = featureReadiness.featureList.filter(
    (f) =>
      f.enabled && (f.status === 'failed_action_required' || f.status === 'temporarily_unavailable')
  )

  return (
    <div className="onboarding-card onboarding-card--welcome" data-testid="onboarding-complete">
      <div
        className={isEmpty ? 'onboarding-brand-mark' : 'onboarding-complete-mark'}
        aria-hidden="true"
      >
        {isEmpty ? <AlertCircle size={34} /> : <CheckCircle2 size={36} />}
      </div>
      <h2 className="onboarding-title">
        {isEmpty ? 'No supported files found' : 'Your library is ready'}
      </h2>
      <p className="onboarding-lead" data-testid="onboarding-complete-summary">
        {summary}
      </p>

      {!isEmpty && activeFeatures.length > 0 && (
        <p className="onboarding-callout onboarding-callout--info" role="status">
          You can start browsing now. We&apos;ll finish preparing{' '}
          {joinReadableList(activeFeatures.map((f) => f.shortLabel.toLowerCase()))} in the
          background.
        </p>
      )}

      {!isEmpty && failedFeatures.length > 0 && (
        <div className="onboarding-callout onboarding-callout--info" role="status">
          <Info size={16} aria-hidden="true" />
          <div>
            <span>
              Your files are ready to browse.{' '}
              {joinReadableList(failedFeatures.map((f) => f.shortLabel))}{' '}
              {failedFeatures.length === 1 ? "isn't" : "aren't"} available yet.
            </span>
            <button type="button" className="onboarding-inline-retry" onClick={onRetryFailed}>
              Try again
            </button>
          </div>
        </div>
      )}

      {!isEmpty && activeFeatures.length === 0 && failedFeatures.length === 0 && (
        <p className="onboarding-microcopy" style={{ textAlign: 'center' }}>
          {featureReadiness.featureList.some((f) => f.enabled)
            ? 'Your optional smart search helpers are ready to use.'
            : 'Optional smart search helpers were skipped — you can turn them on anytime in Settings.'}
        </p>
      )}

      {skippedCount > 0 && (
        <details
          className="onboarding-callout onboarding-callout--info"
          data-testid="onboarding-skipped-files-details"
          style={{ textAlign: 'left', display: 'block' }}
        >
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
            Review skipped files ({formatCount(skippedCount, 'file')})
          </summary>
          {skippedReasonEntries.length > 0 ? (
            <ul style={{ margin: '8px 0 0', paddingLeft: '18px' }}>
              {skippedReasonEntries.map(([reason, count]) => (
                <li key={reason}>
                  {formatOnboardingSkipReason(reason)}: {count.toLocaleString()}
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ margin: '8px 0 0' }}>
              {formatCount(skippedCount, 'item')} could not be included as a supported photo, video,
              or document.
            </p>
          )}
        </details>
      )}

      <p className="onboarding-reassurance">
        Your original files stay unchanged. You can set up a backup anytime in Settings.
      </p>

      <div className="onboarding-actions">
        {isEmpty && (
          <button
            type="button"
            className="btn btn-primary onboarding-primary-btn"
            data-testid="onboarding-choose-another-folder-btn"
            onClick={() => onChooseAnotherFolder?.()}
          >
            <FolderOpen size={17} aria-hidden="true" />
            <span>Choose another folder</span>
          </button>
        )}
        <button
          type="button"
          className={
            isEmpty
              ? 'btn btn-secondary onboarding-secondary-btn'
              : 'btn btn-primary onboarding-primary-btn'
          }
          data-testid="onboarding-explore-library-btn"
          onClick={onExplore}
        >
          <span>{isEmpty ? 'Explore Personal Vault' : 'Explore your library'}</span>
          <ArrowRight size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
