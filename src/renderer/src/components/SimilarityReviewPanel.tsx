/**
 * Personal Vault — Burst & Near-Identical Photos Review Section
 *
 * Groups connected near-identical photos into burst clusters (e.g., 7 shots
 * taken together) using standard thumbnails and plain-language labels so users
 * can mark keeper(s) and extras without touching or deleting originals.
 */

import {
  AlertTriangle,
  Ban,
  Check,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Play,
  RefreshCw,
  RotateCcw,
  Star,
  XCircle
} from 'lucide-react'
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import type {
  SimilarityCandidatePhoto,
  SimilarityGetPairsFilter
} from '../../../shared/validation/ipc-schemas'
import { useSimilarityReview } from '../hooks/useSimilarityReview'
import {
  buildBurstPhotoClusters,
  buildClusterBatchPlan,
  buildKeeperPlan,
  type BurstPhotoCluster
} from '../utils/similarity-clusters'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatDate(ms: number | null): string {
  if (ms === null || ms === undefined || isNaN(ms)) return 'Unknown'
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function ComparisonThumbnail({ photo }: { photo: SimilarityCandidatePhoto }): ReactElement {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [prevPhotoId, setPrevPhotoId] = useState(photo.id)

  if (prevPhotoId !== photo.id) {
    setPrevPhotoId(photo.id)
    setDataUrl(null)
    setLoading(true)
  }

  useEffect(() => {
    let cancelled = false
    if (window.api?.getThumbnail) {
      window.api
        .getThumbnail({
          locationId: photo.id,
          expectedByteSize: photo.byteSize,
          expectedMtimeMs: photo.filesystemMtimeMs,
          priority: 'high'
        })
        .then((res) => {
          if (cancelled) return
          if (res.status === 'ready' && res.dataUrl) {
            setDataUrl(res.dataUrl)
          }
          setLoading(false)
        })
        .catch(() => {
          if (!cancelled) setLoading(false)
        })
    } else {
      Promise.resolve().then(() => {
        if (!cancelled) setLoading(false)
      })
    }
    return () => {
      cancelled = true
    }
  }, [photo.id, photo.byteSize, photo.filesystemMtimeMs])

  if (loading) {
    return (
      <div className="similarity-thumb-placeholder loading">
        <ImageIcon size={24} className="pulse" aria-hidden="true" />
      </div>
    )
  }

  if (dataUrl) {
    return <img src={dataUrl} alt={photo.fileName} className="similarity-thumb-img" />
  }

  return (
    <div className="similarity-thumb-placeholder">
      <ImageIcon size={24} aria-hidden="true" />
    </div>
  )
}

function BurstClusterCard({
  cluster,
  onPickKeeper,
  onBatchAction
}: {
  cluster: BurstPhotoCluster
  onPickKeeper: (cluster: BurstPhotoCluster, photoId: number) => void
  onBatchAction: (cluster: BurstPhotoCluster, action: 'keep_all' | 'not_same' | 'reset') => void
}): ReactElement {
  const keeperCount = cluster.keeperIds.size
  const extraCount = cluster.extraIds.size

  return (
    <article className="burst-cluster-card" data-testid={cluster.id}>
      <div className="burst-cluster-header">
        <div>
          <h3>{cluster.members.length} photos in this group</h3>
          <p className="text-sm text-muted">
            {keeperCount > 0 || extraCount > 0
              ? `${keeperCount} marked to keep · ${extraCount} marked as extra`
              : 'Pick your favorite shot to keep and mark the rest as extras.'}
          </p>
        </div>

        <div className="burst-cluster-actions">
          <span className={`decision-badge ${cluster.status}`}>
            {cluster.status === 'reviewed'
              ? 'Reviewed'
              : cluster.status === 'dismissed'
                ? 'Not the same'
                : 'Needs review'}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid={`burst-keep-all-${cluster.id}`}
            onClick={() => onBatchAction(cluster, 'keep_all')}
          >
            <Check size={14} aria-hidden="true" /> Keep all
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid={`burst-not-same-${cluster.id}`}
            onClick={() => onBatchAction(cluster, 'not_same')}
          >
            <Ban size={14} aria-hidden="true" /> Not the same
          </button>
          {(cluster.status !== 'unreviewed' || keeperCount > 0 || extraCount > 0) && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid={`burst-reset-${cluster.id}`}
              onClick={() => onBatchAction(cluster, 'reset')}
            >
              <RotateCcw size={14} aria-hidden="true" /> Reset
            </button>
          )}
        </div>
      </div>

      <ul className="burst-members-grid" aria-label="Photos in burst group">
        {cluster.members.map((photo) => {
          const isKeeper = cluster.keeperIds.has(photo.id)
          const isExtra = cluster.extraIds.has(photo.id)
          return (
            <li
              key={photo.id}
              className={`photo-card burst-member-card${isKeeper ? ' is-keeper' : isExtra ? ' is-extra' : ''}`}
              data-testid={`burst-member-${photo.id}`}
            >
              <div className="similarity-thumb-box">
                <ComparisonThumbnail photo={photo} />
                {(isKeeper || isExtra) && (
                  <span
                    className={`burst-role-pill ${isKeeper ? 'keeper' : 'extra'}`}
                    data-testid={`burst-member-badge-${photo.id}`}
                  >
                    {isKeeper ? (
                      <>
                        <Star size={12} aria-hidden="true" /> Keeper
                      </>
                    ) : (
                      'Marked as extra'
                    )}
                  </span>
                )}
              </div>

              <div className="burst-member-body">
                <div className="photo-filename" title={photo.fileName}>
                  {photo.fileName}
                </div>
                <div className="text-sm text-muted">{formatBytes(photo.byteSize)}</div>
                <div className="text-sm text-muted">
                  Modified: {formatDate(photo.filesystemMtimeMs)}
                </div>
                <div className="text-sm text-muted">
                  Size:{' '}
                  {photo.width && photo.height ? `${photo.width} × ${photo.height}` : 'Unknown'}
                </div>

                <button
                  type="button"
                  className={`btn btn-sm ${isKeeper ? 'btn-primary' : 'btn-secondary'}`}
                  data-testid={`burst-keep-${photo.id}`}
                  onClick={() => onPickKeeper(cluster, photo.id)}
                >
                  <Star size={14} aria-hidden="true" />
                  <span>{isKeeper ? 'Keeper selected' : 'Keep this one'}</span>
                </button>
              </div>
            </li>
          )
        })}
      </ul>
    </article>
  )
}

export interface SimilarityReviewPanelProps {
  readonly completedScanJobId?: number | null
  readonly onFlagsUpdated?: () => void
}

export function SimilarityReviewPanel({
  completedScanJobId = null,
  onFlagsUpdated
}: SimilarityReviewPanelProps = {}): ReactElement {
  const {
    progress,
    pairs,
    totalCount,
    page,
    totalPages,
    filter,
    isLoadingPairs,
    actionError,
    persistencePending,
    persistenceError,
    startAnalysis,
    cancelAnalysis,
    resumeAnalysis,
    changeFilter,
    goToPage,
    applyClusterPlan,
    retryReconciliation
  } = useSimilarityReview({ completedScanJobId, onFlagsUpdated })

  const clusters = useMemo(() => buildBurstPhotoClusters(pairs), [pairs])

  const percentComplete =
    progress.totalPhotos > 0
      ? Math.round((progress.processedPhotos / progress.totalPhotos) * 100)
      : 0

  return (
    <div className="similarity-panel-layout" data-testid="burst-similarity-panel">
      <div className="similarity-header-card">
        <div className="header-info">
          <p>
            Compare burst shots taken together, pick the best photo to keep, and mark the extras.
            Choices are saved in Personal Vault only — your original files are never modified or
            deleted.
          </p>
        </div>

        {actionError && (
          <div className="notice notice-error" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{actionError}</span>
          </div>
        )}

        {persistencePending && (
          <div className="notice notice-warning" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>
              Pending review persistence: {persistenceError || 'Saving review decisions.'}
            </span>
            <button
              type="button"
              id="retry-similarity-persistence"
              className="btn btn-secondary btn-sm"
              onClick={retryReconciliation}
            >
              <RefreshCw size={14} aria-hidden="true" /> Retry Persistence
            </button>
          </div>
        )}

        <div className="analysis-status-box">
          {progress.status === 'idle' && (
            <div className="status-idle">
              <span>
                Look for burst shots or photos that look almost the same on this computer.
              </span>
              <button
                type="button"
                id="start-similarity-analysis"
                className="btn btn-primary"
                onClick={startAnalysis}
              >
                <Play size={16} aria-hidden="true" /> Find similar photo groups
              </button>
            </div>
          )}

          {progress.status === 'running' && (
            <div className="status-running">
              <div className="progress-bar-container">
                <div className="progress-bar-fill" style={{ width: `${percentComplete}%` }} />
              </div>
              <div className="progress-info-row">
                <span>
                  Comparing photos: {progress.processedPhotos} of {progress.totalPhotos}
                </span>
                <button
                  type="button"
                  id="cancel-similarity-analysis"
                  className="btn btn-secondary btn-cancel"
                  onClick={cancelAnalysis}
                >
                  <XCircle size={16} aria-hidden="true" /> Cancel
                </button>
              </div>
            </div>
          )}

          {progress.status === 'interrupted' && (
            <div className="status-interrupted">
              <div className="alert-interrupted">
                <AlertTriangle size={18} aria-hidden="true" />
                <span>
                  Previous comparison stopped partway ({progress.processedPhotos} of{' '}
                  {progress.totalPhotos} checked).
                </span>
              </div>
              <div className="interrupted-actions">
                <button
                  type="button"
                  id="resume-similarity-analysis"
                  className="btn btn-primary"
                  onClick={resumeAnalysis}
                >
                  <RotateCcw size={16} aria-hidden="true" /> Resume
                </button>
                <button
                  type="button"
                  id="start-similarity-analysis"
                  className="btn btn-secondary"
                  onClick={startAnalysis}
                >
                  <Play size={16} aria-hidden="true" /> Check from start
                </button>
              </div>
            </div>
          )}

          {progress.status === 'cancelled' && (
            <div className="status-cancelled">
              <span>
                Comparison cancelled ({progress.processedPhotos} of {progress.totalPhotos} photos
                checked).
              </span>
              <button
                type="button"
                id="start-similarity-analysis"
                className="btn btn-primary"
                onClick={startAnalysis}
              >
                <RotateCcw size={16} aria-hidden="true" /> Check again
              </button>
            </div>
          )}

          {progress.status === 'completed' && (
            <div className="status-completed">
              <span>
                {clusters.length === 1
                  ? '1 group of photos that look almost the same'
                  : `${clusters.length} groups of photos that look almost the same`}{' '}
                ({progress.totalPhotos} photos checked).
              </span>
              <button
                type="button"
                id="start-similarity-analysis"
                className="btn btn-secondary"
                onClick={startAnalysis}
              >
                <RotateCcw size={16} aria-hidden="true" /> Check again
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="pairs-toolbar">
        <div className="toolbar-filter-group">
          <label htmlFor="similarity-filter-select">Show groups:</label>
          <select
            id="similarity-filter-select"
            className="filter-select"
            value={filter}
            onChange={(e) => changeFilter(e.target.value as SimilarityGetPairsFilter)}
          >
            <option value="all">All</option>
            <option value="unreviewed">Needs review</option>
            <option value="reviewed">Reviewed</option>
            <option value="unrelated">Not the same</option>
          </select>
        </div>

        {totalPages > 1 && (
          <div className="toolbar-pagination">
            <button
              type="button"
              className="btn-icon"
              disabled={page <= 1}
              onClick={() => goToPage(page - 1)}
              aria-label="Previous Page"
            >
              <ChevronLeft size={16} />
            </button>
            <span>
              Page {page} of {totalPages}
            </span>
            <button
              type="button"
              className="btn-icon"
              disabled={page >= totalPages}
              onClick={() => goToPage(page + 1)}
              aria-label="Next Page"
            >
              <ChevronRight size={16} />
            </button>
          </div>
        )}
      </div>

      <div className="pairs-list-container">
        {isLoadingPairs ? (
          <div className="notice" role="status">
            Loading photo groups…
          </div>
        ) : clusters.length === 0 ? (
          <div className="empty-pairs-card">
            <ImageIcon size={32} className="empty-icon" aria-hidden="true" />
            <h3>No similar photo groups found</h3>
            <p>
              {progress.status === 'idle'
                ? 'Click "Find similar photo groups" above to scan your photos for burst shots and near-duplicates.'
                : 'No groups match the selected filter.'}
            </p>
          </div>
        ) : (
          clusters.map((cluster) => (
            <BurstClusterCard
              key={cluster.id}
              cluster={cluster}
              onPickKeeper={(targetCluster, keeperId) =>
                void applyClusterPlan(buildKeeperPlan(targetCluster, keeperId))
              }
              onBatchAction={(targetCluster, action) =>
                void applyClusterPlan(buildClusterBatchPlan(targetCluster, action))
              }
            />
          ))
        )}
      </div>

      <details className="review-details-disclosure" data-testid="similarity-technical-details">
        <summary>Details</summary>
        <p className="text-sm text-muted">
          Algorithm: {progress.algorithmVersion} · Candidate pairs: {totalCount} · Analyzed:{' '}
          {progress.processedPhotos}/{progress.totalPhotos} · Unsupported:{' '}
          {progress.unsupportedPhotos} · Errors: {progress.errorPhotos}. Exact byte-for-byte
          duplicates appear under Exact duplicates.
        </p>
      </details>
    </div>
  )
}
