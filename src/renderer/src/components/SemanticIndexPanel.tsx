import { useState, type ReactElement } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  X,
  XCircle
} from 'lucide-react'
import { useSemanticIndex } from '../hooks/useSemanticIndex'
import {
  consumerPhaseClass,
  consumerPhaseLabel,
  describeProcessingFileError,
  type ConsumerJobPhase
} from '../utils/processing-errors'

export interface SemanticIndexPanelProps {
  readonly onClose?: () => void
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1000 * 1000))} MB`
}

function getFileNameFromPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/)
  return parts[parts.length - 1] || fullPath
}

export function SemanticIndexPanel({ onClose }: SemanticIndexPanelProps): ReactElement {
  const {
    modelStatus,
    indexProgress,
    jobItems,
    itemsTotalCount,
    actionError,
    isBusy,
    loadJobItems,
    downloadModel,
    importModelFromFolder,
    cancelModelProvisioning,
    startIndexing,
    pauseIndexing,
    resumeIndexing,
    cancelIndexing
  } = useSemanticIndex()

  const [showAffected, setShowAffected] = useState(false)
  const [affectedLoading, setAffectedLoading] = useState(false)
  const [affectedItems, setAffectedItems] = useState<typeof jobItems>([])

  const isModelReady = modelStatus.state === 'ready'
  const isModelInstalling = modelStatus.state === 'installing'
  const jobStatus = indexProgress.status

  const totalPhotos = indexProgress.totalCatalogPhotos
  const readyPhotos = Math.min(
    indexProgress.currentIndexedPhotos,
    totalPhotos || indexProgress.currentIndexedPhotos
  )
  const remainingUnindexed = Math.max(0, totalPhotos - indexProgress.currentIndexedPhotos)
  const failedCount = indexProgress.failedPhotos
  const unsupportedCount = indexProgress.unsupportedPhotos
  const attentionCount = failedCount + unsupportedCount
  const hasExceptions = attentionCount > 0

  let phase: ConsumerJobPhase
  if (!isModelReady && !isModelInstalling) {
    phase = 'needs_setup'
  } else if (jobStatus === 'running' || isModelInstalling) {
    phase = 'processing'
  } else if (jobStatus === 'paused' || jobStatus === 'interrupted') {
    phase = 'paused'
  } else if (jobStatus === 'failed') {
    phase = 'failed'
  } else if (hasExceptions) {
    phase = 'completed_with_exceptions'
  } else if (totalPhotos > 0 && remainingUnindexed === 0) {
    phase = 'complete'
  } else if (remainingUnindexed > 0) {
    phase = 'paused'
  } else {
    phase = 'complete'
  }

  const handleToggleAffected = async (): Promise<void> => {
    const next = !showAffected
    setShowAffected(next)
    if (!next || !indexProgress.jobId) return

    setAffectedLoading(true)
    try {
      const api = window.api
      if (api?.getSemanticIndexJobItems) {
        const [failedRes, unsupportedRes] = await Promise.all([
          api.getSemanticIndexJobItems({
            jobId: indexProgress.jobId,
            status: 'failed',
            page: 1,
            pageSize: 100
          }),
          api.getSemanticIndexJobItems({
            jobId: indexProgress.jobId,
            status: 'unsupported',
            page: 1,
            pageSize: 100
          })
        ])
        setAffectedItems([...failedRes.items, ...unsupportedRes.items])
      } else {
        await loadJobItems(indexProgress.jobId, 1, 'failed')
      }
    } finally {
      setAffectedLoading(false)
    }
  }

  const displayAffected =
    affectedItems.length > 0
      ? affectedItems
      : jobItems.filter((i) => i.status === 'failed' || i.status === 'unsupported')

  return (
    <section
      className="semantic-index-panel"
      data-testid="semantic-index-panel"
      aria-label="Photo search status"
    >
      <div className="semantic-panel-header">
        <div className="semantic-panel-title-row">
          <h3>Photo search</h3>
          <span className={consumerPhaseClass(phase)} data-testid="semantic-consumer-status-pill">
            {consumerPhaseLabel(phase)}
          </span>
        </div>
        {onClose && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close Photo search panel"
            data-testid="semantic-index-close-btn"
          >
            <X size={14} aria-hidden="true" />
            <span>Close</span>
          </button>
        )}
      </div>

      {/* Plain-language consumer summary */}
      <div className="semantic-card" data-testid="semantic-consumer-summary">
        {!isModelReady && !isModelInstalling ? (
          <>
            <p>
              <strong>Photo search isn&apos;t set up yet.</strong>
            </p>
            <p className="sub-text">
              Turn on visual search to find photos by what&apos;s inside them (like
              &ldquo;beach&rdquo; or &ldquo;birthday cake&rdquo;). Everything runs privately on this
              computer (one-time {formatMb(modelStatus.requiredBytes)} download).
            </p>
            <div className="semantic-actions-row">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void downloadModel()}
                disabled={isBusy}
              >
                <Download size={14} aria-hidden="true" />
                <span>Turn on photo search</span>
              </button>
            </div>
          </>
        ) : isModelInstalling ? (
          <>
            <p>
              <strong>Setting up photo search…</strong>
            </p>
            <p className="sub-text" data-testid="semantic-model-install-progress">
              Downloading search files ({formatMb(modelStatus.downloadedBytes)} of{' '}
              {formatMb(modelStatus.requiredBytes)}). You can keep browsing your photos while this
              finishes.
            </p>
            <div className="semantic-actions-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void cancelModelProvisioning()}
                data-testid="semantic-model-cancel-btn"
              >
                <XCircle size={14} aria-hidden="true" />
                <span>Cancel setup</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <p data-testid="semantic-index-coverage">
              <strong>
                {readyPhotos.toLocaleString()} of {totalPhotos.toLocaleString()}{' '}
                {totalPhotos === 1 ? 'photo is' : 'photos are'} ready to search by what they
                contain.
              </strong>
            </p>

            {phase === 'complete' && !hasExceptions && totalPhotos > 0 && (
              <p className="semantic-outcome-ok">
                <CheckCircle2 size={14} aria-hidden="true" /> All photos are ready. You can search
                and browse normally.
              </p>
            )}

            {phase === 'processing' && (
              <p className="sub-text">
                Still preparing photos in the background (
                {indexProgress.processedPhotos.toLocaleString()} of{' '}
                {indexProgress.totalPhotos.toLocaleString()} checked). You can continue using
                Personal Vault normally.
              </p>
            )}

            {phase === 'paused' && (
              <p className="sub-text">
                {jobStatus === 'paused' || jobStatus === 'interrupted'
                  ? `Preparation is paused (${indexProgress.pendingPhotos.toLocaleString()} left). You can continue browsing your ready photos.`
                  : `${remainingUnindexed.toLocaleString()} ${remainingUnindexed === 1 ? 'photo is' : 'photos are'} waiting to be prepared. You can continue using Personal Vault.`}
              </p>
            )}

            {hasExceptions && (
              <div className="pv-exceptions-box" data-testid="semantic-exceptions-box">
                <p>
                  <strong>
                    {attentionCount.toLocaleString()} {attentionCount === 1 ? 'photo' : 'photos'}{' '}
                    couldn&apos;t be prepared for visual search.
                  </strong>
                </p>
                <ul className="pv-exceptions-breakdown">
                  {failedCount > 0 && (
                    <li>
                      {failedCount.toLocaleString()} {failedCount === 1 ? 'photo' : 'photos'}{' '}
                      couldn&apos;t be processed.
                    </li>
                  )}
                  {unsupportedCount > 0 && (
                    <li>
                      {unsupportedCount.toLocaleString()}{' '}
                      {unsupportedCount === 1 ? 'file is' : 'files are'} unsupported.
                    </li>
                  )}
                </ul>
                <p className="sub-text">
                  You can continue using Personal Vault and searching your ready photos. Your
                  originals stay untouched. Retrying failed photos is optional.
                </p>
              </div>
            )}

            {actionError && (
              <div
                className="notice notice-error semantic-error-banner"
                role="alert"
                data-testid="semantic-error-banner"
              >
                <AlertTriangle size={16} aria-hidden="true" />
                <div className="notice-content">{actionError}</div>
              </div>
            )}

            <div className="semantic-actions-row">
              {jobStatus === 'running' ? (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void pauseIndexing()}
                    data-testid="semantic-index-pause-btn"
                  >
                    <Pause size={14} aria-hidden="true" />
                    <span>Pause</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void cancelIndexing()}
                    data-testid="semantic-index-cancel-btn"
                  >
                    <XCircle size={14} aria-hidden="true" />
                    <span>Cancel</span>
                  </button>
                </>
              ) : jobStatus === 'paused' || jobStatus === 'interrupted' ? (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void resumeIndexing()}
                    data-testid="semantic-index-resume-btn"
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    <span>Resume</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void cancelIndexing()}
                    data-testid="semantic-index-cancel-btn"
                  >
                    <XCircle size={14} aria-hidden="true" />
                    <span>Cancel</span>
                  </button>
                </>
              ) : failedCount > 0 || remainingUnindexed > 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={isBusy}
                  onClick={() => void startIndexing()}
                  data-testid="semantic-index-start-btn"
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>
                    {failedCount > 0 ? 'Retry failed photos' : 'Prepare remaining photos'}
                  </span>
                </button>
              ) : null}

              {hasExceptions && indexProgress.jobId && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="semantic-attention-toggle"
                  aria-expanded={showAffected}
                  onClick={() => void handleToggleAffected()}
                >
                  <span>{showAffected ? 'Hide affected photos' : 'View affected photos'}</span>
                </button>
              )}
            </div>

            {showAffected && hasExceptions && (
              <div className="attention-files-body" data-testid="semantic-attention-list">
                {affectedLoading ? (
                  <p className="sub-text">Loading affected photos…</p>
                ) : displayAffected.length > 0 ? (
                  <ul className="attention-files-ul">
                    {displayAffected.map((item) => (
                      <li key={item.id} className="attention-file-row">
                        <div>
                          <strong title={item.originalPath}>
                            {getFileNameFromPath(item.originalPath)}
                          </strong>{' '}
                          <span className="attention-file-status">
                            ({item.status === 'unsupported' ? 'Unsupported' : 'Could not process'})
                          </span>
                        </div>
                        <div className="metadata-warning-inline">
                          {describeProcessingFileError(item.errorCode, item.errorMessage)}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="sub-text">
                    Showing {itemsTotalCount.toLocaleString()} indexed job items.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Technical details strictly collapsed under Advanced */}
      <details className="pv-advanced-details" data-testid="semantic-advanced-details">
        <summary>Advanced technical details</summary>
        <div className="semantic-panel-grid pv-advanced-body">
          <div className="semantic-card" data-testid="semantic-model-card">
            <div className="semantic-card-header">
              <strong>
                <Cpu size={14} aria-hidden="true" /> Pinned Local Model (
                <code>{modelStatus.modelId}</code>)
              </strong>
              <span
                className={`semantic-badge semantic-badge-${modelStatus.state}`}
                data-testid="semantic-model-state-badge"
              >
                Model: {modelStatus.state.toUpperCase()}
              </span>
            </div>

            <div className="semantic-card-body">
              <p className="sub-text" data-testid="semantic-scope-note">
                Local indexing computes 512-dimensional visual embeddings on CPU for offline
                semantic similarity search. Embeddings are derived similarity vectors — not factual
                labels.
              </p>
              <div className="semantic-detail-line">
                <span>
                  Requirement: ~149 MiB ({formatMiB(modelStatus.requiredBytes)}) · CPU ONNX
                </span>
                <span>
                  Recipe: <code>{modelStatus.preprocessingVersion}</code>
                </span>
                <span>Dimensions: {modelStatus.dimensions}</span>
              </div>

              {(modelStatus.error ||
                modelStatus.lastReplacementError ||
                indexProgress.lastError) && (
                <div className="metadata-warning-inline">
                  {modelStatus.error && <div>Model error: {modelStatus.error}</div>}
                  {modelStatus.lastReplacementError && (
                    <div>Replacement error: {modelStatus.lastReplacementError}</div>
                  )}
                  {indexProgress.lastError && <div>Indexing error: {indexProgress.lastError}</div>}
                </div>
              )}

              <div className="semantic-actions-row">
                {!isModelInstalling && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void downloadModel()}
                      disabled={isBusy}
                      data-testid="semantic-model-download-btn"
                    >
                      <Download size={14} aria-hidden="true" />
                      <span>
                        {isModelReady
                          ? 'Re-verify / Replace via Download (~149 MiB)'
                          : 'Download Verified Model (~149 MiB)'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void importModelFromFolder()}
                      disabled={isBusy}
                      data-testid="semantic-model-import-btn"
                    >
                      <FolderOpen size={14} aria-hidden="true" />
                      <span>Import Offline Model Folder</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="semantic-card" data-testid="semantic-index-card">
            <div className="semantic-card-header">
              <strong>Index job diagnostics</strong>
              <span
                className={`semantic-badge semantic-job-badge-${jobStatus}`}
                data-testid="semantic-index-job-status"
              >
                Status: {jobStatus.toUpperCase()}
              </span>
            </div>
            <div className="semantic-card-body">
              <div className="semantic-detail-line" data-testid="semantic-index-summary">
                <span>
                  {indexProgress.processedPhotos} indexed ({indexProgress.reusedPhotos} reused) ·{' '}
                  {indexProgress.unsupportedPhotos} unsupported · {indexProgress.failedPhotos}{' '}
                  failed · {indexProgress.pendingPhotos} pending
                </span>
              </div>
              {isModelReady && jobStatus !== 'running' && (
                <div className="semantic-actions-row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void startIndexing()}
                  >
                    <Play size={14} aria-hidden="true" />
                    <span>Run catch-up pass</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </details>
    </section>
  )
}
