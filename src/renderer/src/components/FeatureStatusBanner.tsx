import { useState, type ReactElement } from 'react'
import { Info, Loader2, X } from 'lucide-react'
import {
  joinReadableList,
  type FeatureId,
  type FeatureReadinessItem
} from '../utils/feature-status'

export interface ConsolidatedIssueSummary {
  readonly headline: string
  readonly message: string
  readonly failedIds: readonly FeatureId[]
  readonly details: readonly { readonly label: string; readonly detail: string }[]
}

export function summarizeConsolidatedFeatureIssue(
  items: readonly FeatureReadinessItem[]
): ConsolidatedIssueSummary | null {
  const failed = items.filter(
    (item) =>
      item.enabled &&
      (item.status === 'failed_action_required' || item.status === 'temporarily_unavailable')
  )
  if (failed.length === 0) return null

  const names = failed.map((f) => f.shortLabel.toLowerCase())
  const onlySearch = failed.every(
    (f) => f.id === 'photoSearch' || f.id === 'documentSearch' || f.id === 'scannedOcr'
  )

  const headline = onlySearch
    ? 'Your photos and documents are ready to browse.'
    : 'Your library is ready to browse.'

  let message: string
  if (failed.length === 1) {
    const first = failed[0]!
    message = `${first.shortLabel} isn't available yet. ${first.error?.userMessage ?? ''}`.trim()
  } else {
    const firstError = failed.find((f) => f.error)?.error
    message = `${joinReadableList(names).replace(/^./, (c) => c.toUpperCase())} aren't available yet. ${firstError?.userMessage ?? ''}`.trim()
  }

  return {
    headline,
    message,
    failedIds: failed.map((f) => f.id),
    details: failed.map((f) => ({
      label: f.label,
      detail: f.error?.technicalDetail ?? 'No additional diagnostic details available.'
    }))
  }
}

export interface FeatureStatusBannerProps {
  readonly items: readonly FeatureReadinessItem[]
  readonly onRetryAll: () => void
  readonly testId?: string
}

export function FeatureStatusBanner({
  items,
  onRetryAll,
  testId = 'feature-status-banner'
}: FeatureStatusBannerProps): ReactElement | null {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const [showDetails, setShowDetails] = useState(false)

  const activeItems = items.filter(
    (i) => i.status === 'downloading' || i.status === 'preparing'
  )
  const issue = summarizeConsolidatedFeatureIssue(items)

  if (activeItems.length === 0 && !issue) {
    return null
  }

  const issueKey = issue ? issue.failedIds.join(',') : ''
  if (activeItems.length === 0 && issue && dismissedKey === issueKey) {
    return null
  }

  if (activeItems.length > 0) {
    const first = activeItems[0]!
    const label =
      activeItems.length === 1
        ? (first.progressLabel ?? `${first.shortLabel} is getting ready…`)
        : `Getting ${activeItems.map((a) => a.shortLabel.toLowerCase()).join(' and ')} ready in the background…`
    return (
      <section
        className="feature-status-banner feature-status-banner--active"
        data-testid={testId}
        role="status"
        aria-live="polite"
      >
        <div className="feature-status-banner-main">
          <Loader2 size={16} className="spin" aria-hidden="true" />
          <div className="feature-status-banner-text">
            <strong>{label}</strong>
            <span>You can keep browsing and enjoying your library.</span>
          </div>
        </div>
      </section>
    )
  }

  if (!issue) return null

  return (
    <section
      className="feature-status-banner feature-status-banner--info"
      data-testid={testId}
      role="status"
    >
      <div className="feature-status-banner-row">
        <div className="feature-status-banner-main">
          <Info size={16} className="feature-status-icon" aria-hidden="true" />
          <div className="feature-status-banner-text">
            <strong>{issue.headline}</strong>
            <span>{issue.message}</span>
          </div>
        </div>
        <div className="feature-status-banner-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid={`${testId}-retry-btn`}
            onClick={onRetryAll}
          >
            Try again
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid={`${testId}-details-btn`}
            aria-expanded={showDetails}
            onClick={() => setShowDetails((prev) => !prev)}
          >
            Details
          </button>
          <button
            type="button"
            className="feature-status-dismiss-btn"
            data-testid={`${testId}-dismiss-btn`}
            aria-label="Hide notice"
            onClick={() => setDismissedKey(issueKey)}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      {showDetails && (
        <div className="feature-status-details" data-testid={`${testId}-details`}>
          <ul>
            {issue.details.map((entry) => (
              <li key={entry.label}>
                <strong>{entry.label}:</strong> <code>{entry.detail}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
