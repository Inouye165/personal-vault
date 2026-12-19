import type { ReactElement } from 'react'
import { ArrowRight, CheckCircle2, Info } from 'lucide-react'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import { formatCount, joinReadableList } from '../../utils/feature-status'
import type { LibraryMediaCounts } from './PreparingLibraryStep'

export interface SetupCompleteStepProps {
  readonly counts: LibraryMediaCounts
  readonly featureReadiness: FeatureReadinessState
  readonly onExplore: () => void
  readonly onRetryFailed: () => void
}

export function SetupCompleteStep({
  counts,
  featureReadiness,
  onExplore,
  onRetryFailed
}: SetupCompleteStepProps): ReactElement {
  const parts: string[] = []
  if (counts.photos > 0) parts.push(formatCount(counts.photos, 'photo'))
  if (counts.videos > 0) parts.push(formatCount(counts.videos, 'video'))
  if (counts.documents > 0) parts.push(formatCount(counts.documents, 'document'))

  const summary =
    parts.length > 0
      ? `${joinReadableList(parts)} are ready to browse.`
      : 'Your library is ready to browse.'

  const activeFeatures = featureReadiness.featureList.filter(
    (f) => f.enabled && (f.status === 'downloading' || f.status === 'preparing')
  )
  const failedFeatures = featureReadiness.featureList.filter(
    (f) =>
      f.enabled && (f.status === 'failed_action_required' || f.status === 'temporarily_unavailable')
  )

  return (
    <div className="onboarding-card onboarding-card--welcome" data-testid="onboarding-complete">
      <div className="onboarding-complete-mark" aria-hidden="true">
        <CheckCircle2 size={36} />
      </div>
      <h2 className="onboarding-title">Your library is ready</h2>
      <p className="onboarding-lead" data-testid="onboarding-complete-summary">
        {summary}
      </p>

      {activeFeatures.length > 0 && (
        <p className="onboarding-callout onboarding-callout--info" role="status">
          You can start browsing now. We&apos;ll finish preparing{' '}
          {joinReadableList(activeFeatures.map((f) => f.shortLabel.toLowerCase()))} in the
          background.
        </p>
      )}

      {failedFeatures.length > 0 && (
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

      {activeFeatures.length === 0 && failedFeatures.length === 0 && (
        <p className="onboarding-microcopy" style={{ textAlign: 'center' }}>
          {featureReadiness.featureList.some((f) => f.enabled)
            ? 'Your optional smart search helpers are ready to use.'
            : 'Optional smart search helpers were skipped — you can turn them on anytime in Settings.'}
        </p>
      )}

      <p className="onboarding-reassurance">
        Your original files remain unchanged in their folders. You can set up a backup anytime in
        Settings.
      </p>

      <div className="onboarding-actions">
        <button
          type="button"
          className="btn btn-primary onboarding-primary-btn"
          data-testid="onboarding-explore-library-btn"
          onClick={onExplore}
        >
          <span>Explore your library</span>
          <ArrowRight size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
