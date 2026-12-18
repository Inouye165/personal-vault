import type { ReactElement } from 'react'
import { AlertCircle, ArrowRight, CheckCircle2, Loader2, Pause, Play, X } from 'lucide-react'
import type { ScanJobProgress } from '../../../../shared/validation/ipc-schemas'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import { formatCount } from '../../utils/feature-status'

export interface LibraryMediaCounts {
  readonly photos: number
  readonly videos: number
  readonly documents: number
}

export interface PreparingLibraryStepProps {
  readonly scanJob: ScanJobProgress | null
  readonly scanActionError: string | null
  readonly counts: LibraryMediaCounts
  readonly featureReadiness: FeatureReadinessState
  readonly requestedFeatures: {
    readonly photoSearch: boolean
    readonly peoplePets: boolean
    readonly documentSearch: boolean
    readonly scannedOcr: boolean
  }
  readonly onPauseScan: () => void
  readonly onResumeScan: () => void
  readonly onCancelScan: () => void
  readonly onStartBrowsing: () => void
}

export function PreparingLibraryStep({
  scanJob,
  scanActionError,
  counts,
  featureReadiness,
  requestedFeatures,
  onPauseScan,
  onResumeScan,
  onCancelScan,
  onStartBrowsing
}: PreparingLibraryStepProps): ReactElement {
  const totalFound = Math.max(
    counts.photos + counts.videos + counts.documents,
    scanJob?.discoveredCount ?? 0
  )
  const canStartBrowsing = totalFound > 0
  const isScanning = scanJob?.status === 'running'
  const isPaused = scanJob?.status === 'paused' || scanJob?.status === 'interrupted'
  const isScanComplete = scanJob?.status === 'completed'
  const isScanFailed = scanJob?.status === 'failed' || scanJob?.status === 'cancelled'
  const hasKnownTotal = Boolean(
    scanJob && scanJob.totalFilesToHash > 0 && scanJob.phase === 'hashing'
  )
  const percent =
    hasKnownTotal && scanJob
      ? Math.min(100, Math.round((scanJob.hashedCount / scanJob.totalFilesToHash) * 100))
      : null

  const activeFeatureRows = (
    [
      requestedFeatures.peoplePets ? featureReadiness.features.peoplePets : null,
      requestedFeatures.photoSearch ? featureReadiness.features.photoSearch : null,
      requestedFeatures.documentSearch ? featureReadiness.features.documentSearch : null,
      requestedFeatures.scannedOcr ? featureReadiness.features.scannedOcr : null
    ] as const
  ).filter((item): item is NonNullable<typeof item> => item !== null)

  return (
    <div className="onboarding-card" data-testid="onboarding-preparing">
      <div className="onboarding-step-header">
        <h2 className="onboarding-title">Getting your library ready</h2>
        <p className="onboarding-lead">
          {canStartBrowsing
            ? 'You can start browsing now. We’ll finish preparing everything in the background.'
            : 'Looking through your selected folders without changing any original files.'}
        </p>
      </div>

      {scanActionError && (
        <div className="onboarding-callout onboarding-callout--warn" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{scanActionError}</span>
        </div>
      )}

      <div className="onboarding-progress-panel">
        <div className="onboarding-progress-status" role="status" aria-live="polite">
          {isScanComplete ? (
            <CheckCircle2 size={18} className="onboarding-ok-icon" aria-hidden="true" />
          ) : isScanFailed ? (
            <AlertCircle size={18} className="onboarding-warn-icon" aria-hidden="true" />
          ) : isPaused ? (
            <Pause size={18} aria-hidden="true" />
          ) : (
            <Loader2 size={18} className="spin" aria-hidden="true" />
          )}
          <span>
            {isScanComplete
              ? 'Finished checking your folders'
              : isPaused
                ? 'Paused — your progress is saved'
                : isScanFailed
                  ? 'Stopped before finishing'
                  : scanJob?.phase === 'hashing'
                    ? 'Reading photos, videos and documents…'
                    : 'Finding files in your folders…'}
          </span>
        </div>

        {!isScanComplete && !isScanFailed && (
          <progress
            className="onboarding-progress-bar"
            aria-label="Library setup progress"
            max={hasKnownTotal ? 100 : undefined}
            value={percent !== null ? percent : undefined}
          />
        )}

        <ul className="onboarding-checklist" aria-label="Items found">
          {counts.photos > 0 && (
            <li>
              <CheckCircle2 size={16} className="onboarding-ok-icon" aria-hidden="true" />
              <span>{formatCount(counts.photos, 'photo')} found</span>
            </li>
          )}
          {counts.videos > 0 && (
            <li>
              <CheckCircle2 size={16} className="onboarding-ok-icon" aria-hidden="true" />
              <span>{formatCount(counts.videos, 'video')} found</span>
            </li>
          )}
          {counts.documents > 0 && (
            <li>
              <CheckCircle2 size={16} className="onboarding-ok-icon" aria-hidden="true" />
              <span>{formatCount(counts.documents, 'document')} found</span>
            </li>
          )}
          {counts.photos === 0 &&
            counts.videos === 0 &&
            counts.documents === 0 &&
            totalFound > 0 && (
              <li>
                <CheckCircle2 size={16} className="onboarding-ok-icon" aria-hidden="true" />
                <span>{formatCount(totalFound, 'file')} found</span>
              </li>
            )}
        </ul>

        {activeFeatureRows.length > 0 && (
          <ul className="onboarding-feature-progress-list" aria-label="Optional feature progress">
            {activeFeatureRows.map((feat) => {
              const isWorking = feat.status === 'downloading' || feat.status === 'preparing'
              const isReady =
                feat.status === 'available' || feat.status === 'completed_with_skipped'
              const isFailed =
                feat.status === 'failed_action_required' ||
                feat.status === 'temporarily_unavailable'
              return (
                <li key={feat.id}>
                  {isReady ? (
                    <CheckCircle2 size={15} className="onboarding-ok-icon" aria-hidden="true" />
                  ) : isFailed ? (
                    <AlertCircle size={15} className="onboarding-warn-icon" aria-hidden="true" />
                  ) : isWorking ? (
                    <Loader2 size={15} className="spin" aria-hidden="true" />
                  ) : (
                    <Loader2 size={15} aria-hidden="true" />
                  )}
                  <span>
                    {isReady
                      ? `${feat.shortLabel} is ready`
                      : isFailed
                        ? `${feat.shortLabel} isn't ready yet — you can retry later`
                        : (feat.progressLabel ??
                          `Waiting to prepare ${feat.shortLabel.toLowerCase()}…`)}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="onboarding-nav-bar">
        <div className="onboarding-inline-actions">
          {isScanning && (
            <>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onPauseScan}>
                <Pause size={14} aria-hidden="true" />
                <span>Pause</span>
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onCancelScan}>
                <X size={14} aria-hidden="true" />
                <span>Cancel</span>
              </button>
            </>
          )}
          {isPaused && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onResumeScan}>
              <Play size={14} aria-hidden="true" />
              <span>Resume</span>
            </button>
          )}
        </div>

        <button
          type="button"
          className="btn btn-primary"
          data-testid="onboarding-start-browsing-btn"
          disabled={!canStartBrowsing && !isScanComplete}
          title={
            !canStartBrowsing && !isScanComplete
              ? 'Available as soon as the first files are found'
              : undefined
          }
          onClick={onStartBrowsing}
        >
          <span>Start browsing</span>
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
      {!canStartBrowsing && !isScanComplete && !isScanFailed && (
        <p className="onboarding-microcopy" style={{ textAlign: 'right', marginTop: '-6px' }}>
          You can start browsing as soon as the first files are found.
        </p>
      )}
    </div>
  )
}
