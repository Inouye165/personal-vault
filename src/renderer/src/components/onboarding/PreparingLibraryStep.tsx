import type { ReactElement } from 'react'
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  X
} from 'lucide-react'
import type { ScanJobProgress } from '../../../../shared/validation/ipc-schemas'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import { formatCount } from '../../utils/feature-status'
import { formatPlainScanError, hasTechnicalCode } from './onboarding-copy'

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
  readonly onRetryScan?: () => void
  readonly onChooseAnotherFolder?: () => void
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
  onStartBrowsing,
  onRetryScan,
  onChooseAnotherFolder
}: PreparingLibraryStepProps): ReactElement {
  const totalFound = Math.max(
    counts.photos + counts.videos + counts.documents,
    scanJob?.discoveredCount ?? 0
  )
  const canStartBrowsing = totalFound > 0
  const isScanning = !scanJob || scanJob.status === 'running'
  const isPaused = scanJob?.status === 'paused'
  const isInterrupted = scanJob?.status === 'interrupted'
  const isScanComplete = scanJob?.status === 'completed'
  const isCancelled = scanJob?.status === 'cancelled'
  const isFailed = scanJob?.status === 'failed'
  const isStopped = isCancelled || isFailed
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

  const rawError = scanActionError ?? scanJob?.errorMessage ?? null
  const plainError = rawError
    ? formatPlainScanError(
        rawError,
        "Personal Vault couldn't finish scanning that folder. Your original files were not changed."
      )
    : null
  const showErrorDetails = Boolean(rawError && hasTechnicalCode(rawError))

  const title = isScanComplete
    ? canStartBrowsing
      ? 'Finished checking your folders'
      : 'No supported files found'
    : isFailed
      ? canStartBrowsing
        ? 'Scanning stopped before finishing'
        : "We couldn't finish scanning that folder"
      : isCancelled
        ? canStartBrowsing
          ? 'Setup stopped'
          : 'Setup stopped before finding files'
        : isInterrupted
          ? 'Setup was interrupted'
          : isPaused
            ? 'Setup is paused'
            : 'Getting your library ready'

  const lead = isScanComplete
    ? canStartBrowsing
      ? 'Everything found is ready to browse. Your original files stay unchanged.'
      : 'No supported photos, videos, or documents were found in that folder. Your original files stay unchanged.'
    : isFailed
      ? canStartBrowsing
        ? `We found ${formatCount(totalFound, 'item')} before running into a problem. You can browse what's already found, try again, or choose another folder.`
        : (plainError ??
          "Personal Vault couldn't read the selected folder. Your original files stay unchanged.")
      : isCancelled
        ? canStartBrowsing
          ? `We found ${formatCount(totalFound, 'item')} before stopping. You can browse what's already found, try again, or choose another folder.`
          : 'No files were found before scanning stopped. Your original files stay unchanged.'
        : isInterrupted
          ? canStartBrowsing
            ? 'Your progress is saved. You can resume scanning, choose another folder, or browse the files found so far.'
            : "Your last scan didn't finish before Personal Vault closed. You can resume scanning or choose another folder."
          : isPaused
            ? canStartBrowsing
              ? "Your progress is saved. Resume when you're ready, or start browsing the files found so far."
              : "Your progress is saved. Resume when you're ready, or cancel and choose another folder."
            : canStartBrowsing
              ? 'You can start browsing now. We’ll finish preparing everything in the background.'
              : 'Looking through your selected folders without changing any original files.'

  const statusText = isScanComplete
    ? canStartBrowsing
      ? 'Finished checking your folders'
      : 'No supported files found'
    : isInterrupted
      ? 'Interrupted — your progress is saved'
      : isPaused
        ? 'Paused — your progress is saved'
        : isFailed
          ? canStartBrowsing
            ? `Stopped — ${formatCount(totalFound, 'item')} found so far`
            : 'Scanning stopped before finishing'
          : isCancelled
            ? canStartBrowsing
              ? `Stopped — ${formatCount(totalFound, 'item')} found so far`
              : 'Stopped before finding any files'
            : scanJob?.phase === 'hashing'
              ? 'Reading photos, videos and documents…'
              : 'Finding files in your folders…'

  const handleRetry = () => {
    if (onRetryScan) {
      onRetryScan()
      return
    }
    onResumeScan()
  }

  const handleChooseAnother = () => {
    if (onChooseAnotherFolder) {
      onChooseAnotherFolder()
      return
    }
    onCancelScan()
  }

  return (
    <div className="onboarding-card" data-testid="onboarding-preparing">
      <div className="onboarding-step-header">
        <h2 className="onboarding-title">{title}</h2>
        <p className="onboarding-lead">{lead}</p>
      </div>

      {plainError && (!isFailed || canStartBrowsing || scanActionError) && (
        <div className="onboarding-callout onboarding-callout--warn" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <div>
            <span>{plainError}</span>
            {showErrorDetails && rawError && (
              <details className="settings-error-details">
                <summary>Technical details</summary>
                <code>{rawError}</code>
              </details>
            )}
          </div>
        </div>
      )}

      {isFailed && !canStartBrowsing && !scanActionError && showErrorDetails && rawError && (
        <details className="settings-error-details" style={{ marginBottom: '12px' }}>
          <summary>Technical details</summary>
          <code>{rawError}</code>
        </details>
      )}

      <div className="onboarding-progress-panel">
        <div className="onboarding-progress-status" role="status" aria-live="polite">
          {isScanComplete && canStartBrowsing ? (
            <CheckCircle2 size={18} className="onboarding-ok-icon" aria-hidden="true" />
          ) : isStopped || (isScanComplete && !canStartBrowsing) ? (
            <AlertCircle size={18} className="onboarding-warn-icon" aria-hidden="true" />
          ) : isPaused || isInterrupted ? (
            <Pause size={18} aria-hidden="true" />
          ) : (
            <Loader2 size={18} className="spin" aria-hidden="true" />
          )}
          <span>{statusText}</span>
        </div>

        {isScanning && (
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
              const isFeatFailed =
                feat.status === 'failed_action_required' ||
                feat.status === 'temporarily_unavailable'
              const label = isReady
                ? `${feat.shortLabel} is ready`
                : isFeatFailed
                  ? `${feat.shortLabel} isn't ready yet — you can browse normally and retry later`
                  : isStopped && !isWorking
                    ? `${feat.shortLabel} paused — you can turn it on anytime in Settings`
                    : (feat.progressLabel ?? `Waiting to prepare ${feat.shortLabel.toLowerCase()}…`)
              return (
                <li key={feat.id}>
                  {isReady ? (
                    <CheckCircle2 size={15} className="onboarding-ok-icon" aria-hidden="true" />
                  ) : isFeatFailed ? (
                    <AlertCircle size={15} className="onboarding-warn-icon" aria-hidden="true" />
                  ) : isWorking ? (
                    <Loader2 size={15} className="spin" aria-hidden="true" />
                  ) : (
                    <Pause size={15} aria-hidden="true" />
                  )}
                  <span>{label}</span>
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
            <>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onResumeScan}>
                <Play size={14} aria-hidden="true" />
                <span>Resume</span>
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onCancelScan}>
                <X size={14} aria-hidden="true" />
                <span>Cancel</span>
              </button>
            </>
          )}
          {isInterrupted && (
            <>
              <button type="button" className="btn btn-primary btn-sm" onClick={onResumeScan}>
                <Play size={14} aria-hidden="true" />
                <span>Resume</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="onboarding-choose-another-folder-btn"
                onClick={handleChooseAnother}
              >
                <FolderOpen size={14} aria-hidden="true" />
                <span>Choose another folder</span>
              </button>
            </>
          )}
          {isStopped && (
            <>
              <button
                type="button"
                className={`btn ${canStartBrowsing ? 'btn-secondary' : 'btn-primary'} btn-sm`}
                data-testid="onboarding-retry-scan-btn"
                onClick={handleRetry}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Try again</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="onboarding-choose-another-folder-btn"
                onClick={handleChooseAnother}
              >
                <FolderOpen size={14} aria-hidden="true" />
                <span>Choose another folder</span>
              </button>
            </>
          )}
          {isScanComplete && !canStartBrowsing && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="onboarding-choose-another-folder-btn"
              onClick={handleChooseAnother}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>Choose another folder</span>
            </button>
          )}
        </div>

        {canStartBrowsing ? (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="onboarding-start-browsing-btn"
            onClick={onStartBrowsing}
          >
            <span>Start browsing</span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        ) : isStopped || isInterrupted || isScanComplete ? (
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="onboarding-explore-vault-btn"
            onClick={onStartBrowsing}
          >
            <span>Explore Personal Vault</span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="onboarding-start-browsing-btn"
            disabled
            title="Available as soon as the first files are found"
            onClick={onStartBrowsing}
          >
            <span>Start browsing</span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      {!canStartBrowsing && isScanning && (
        <p className="onboarding-microcopy" style={{ textAlign: 'right', marginTop: '-6px' }}>
          You can start browsing as soon as the first files are found.
        </p>
      )}
    </div>
  )
}
