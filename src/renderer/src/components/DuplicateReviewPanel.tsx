import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  CheckCircle,
  Copy,
  AlertTriangle,
  FolderSearch,
  RotateCcw,
  Star,
  ChevronLeft,
  ChevronRight,
  Info
} from 'lucide-react'
import { useDuplicateReview } from '../hooks/useDuplicateReview'
import { SimilarityReviewPanel } from './SimilarityReviewPanel'
import type { DuplicateReviewFilter, ScanJobProgress } from '../../../shared/validation/ipc-schemas'

export interface DuplicateReviewPanelProps {
  readonly initialTab?: 'exact' | 'similar'
  readonly origin?: 'all' | 'photos' | 'settings'
  readonly onBack?: () => void
  readonly scanJob?: ScanJobProgress | null
  readonly onScanForDuplicates?: (roots: readonly string[]) => void
  readonly onResumeScan?: () => void
  readonly onBurstFlagsUpdated?: () => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDate(ms: number | null): string {
  if (ms === null || ms === undefined) return 'Unknown'
  return new Date(ms).toLocaleString()
}

export function DuplicateReviewPanel({
  initialTab = 'exact',
  origin,
  onBack,
  scanJob = null,
  onScanForDuplicates,
  onResumeScan,
  onBurstFlagsUpdated
}: DuplicateReviewPanelProps = {}) {
  const completedScanJobId = scanJob?.status === 'completed' ? scanJob.jobId : null
  const review = useDuplicateReview({ completedScanJobId })
  const [tabState, setTabState] = useState<{
    readonly initialTab: 'exact' | 'similar'
    readonly value: 'exact' | 'similar'
  }>({ initialTab, value: initialTab })
  const activeSection = tabState.initialTab === initialTab ? tabState.value : initialTab
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  const setActiveSection = (nextTab: 'exact' | 'similar') => {
    setTabState({ initialTab, value: nextTab })
  }

  const backLabel =
    origin === 'all'
      ? 'Back to All Items'
      : origin === 'photos'
        ? 'Back to Photos'
        : origin === 'settings'
          ? 'Back to Settings'
          : 'Back'

  const isScanActive = scanJob?.status === 'running' || scanJob?.status === 'paused'
  const needsScan =
    review.unhashedFileCount > 0 ||
    scanJob?.status === 'interrupted' ||
    scanJob?.status === 'cancelled' ||
    scanJob?.status === 'failed'

  const handleSelectGroup = (group: (typeof review.groups)[0]) => {
    review.selectGroup(group)
  }

  const handleToggleReviewed = async () => {
    if (!review.selectedGroup) return
    const newStatus = review.selectedGroup.reviewStatus === 'reviewed' ? 'unreviewed' : 'reviewed'
    await review.submitReview(newStatus, review.selectedGroup.preferredLocationId)
  }

  const handleSetPreferred = async (fileLocationId: number) => {
    if (!review.selectedGroup) return
    await review.submitReview(review.selectedGroup.reviewStatus, fileLocationId)
  }

  const handleClearPreferred = async () => {
    if (!review.selectedGroup) return
    await review.submitReview(review.selectedGroup.reviewStatus, null)
  }

  const isGroupUnavailable =
    !review.isLoadingMembers &&
    !review.membersError &&
    review.selectedGroup !== null &&
    review.totalMembers < 2

  const isReviewActionDisabled =
    review.isSavingReview ||
    review.isLoadingMembers ||
    Boolean(review.membersError) ||
    isGroupUnavailable

  return (
    <div className="duplicate-review-container" data-testid="review-duplicates-view">
      <div className="review-duplicates-header">
        <div className="review-duplicates-title-row">
          {onBack && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="review-duplicates-back-btn"
              onClick={onBack}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{backLabel}</span>
            </button>
          )}
          <h2 ref={headingRef} tabIndex={-1} data-testid="review-duplicates-heading">
            Review duplicates
          </h2>
        </div>

        <div
          className="duplicate-sections-tabs"
          role="tablist"
          aria-label="Review duplicates"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault()
              const next = activeSection === 'exact' ? 'similar' : 'exact'
              setActiveSection(next)
              const targetId =
                next === 'exact' ? 'duplicate-section-exact-tab' : 'duplicate-section-burst-tab'
              document.querySelector<HTMLButtonElement>(`[data-testid="${targetId}"]`)?.focus()
            }
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'exact'}
            className={`btn btn-sm ${activeSection === 'exact' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="duplicate-section-exact-tab"
            onClick={() => setActiveSection('exact')}
          >
            Exact duplicates
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'similar'}
            className={`btn btn-sm ${activeSection === 'similar' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="duplicate-section-burst-tab"
            onClick={() => setActiveSection('similar')}
          >
            Bursts &amp; similar photos
          </button>
        </div>
      </div>

      {activeSection === 'similar' ? (
        <SimilarityReviewPanel
          completedScanJobId={completedScanJobId}
          onFlagsUpdated={onBurstFlagsUpdated}
        />
      ) : (
        <>
          {/* Loading state */}
          {review.isLoadingGroups && (
            <div className="notice" role="status">
              Loading duplicate groups…
            </div>
          )}

          {/* Error state */}
          {review.groupsError && (
            <div className="notice notice-error" role="alert">
              <strong>Failed to load duplicate groups</strong>
              <p>{review.groupsError}</p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void review.refresh()}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Refresh duplicate list</span>
              </button>
            </div>
          )}

          {/* Confirmed empty library state: hide sidebar, 0 counter, and filters */}
          {!review.isLoadingGroups && !review.groupsError && review.totalLibraryGroups === 0 && (
            <div
              className="empty-state-card duplicates-empty"
              role="status"
              data-testid="exact-duplicates-empty-library"
            >
              <div className="empty-icon-wrap" aria-hidden="true">
                <CheckCircle size={28} />
              </div>
              <h3 className="empty-title">No exact duplicates found.</h3>
              {isScanActive ? (
                <p className="empty-description">Scanning for duplicates…</p>
              ) : (
                needsScan &&
                (onScanForDuplicates || onResumeScan) && (
                  <>
                    <p className="empty-description">
                      {review.unhashedFileCount > 0
                        ? `${review.unhashedFileCount.toLocaleString()} ${review.unhashedFileCount === 1 ? 'file hasn’t' : 'files haven’t'} been checked for duplicate matches yet.`
                        : 'Your previous duplicate scan stopped before finishing.'}
                    </p>
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid="scan-for-duplicates-btn"
                      onClick={() => {
                        if (scanJob?.status === 'interrupted' && onResumeScan) {
                          onResumeScan()
                        } else {
                          onScanForDuplicates?.(review.connectedRoots)
                        }
                      }}
                    >
                      <FolderSearch size={16} aria-hidden="true" />
                      <span>
                        {scanJob?.status === 'interrupted' && onResumeScan
                          ? 'Resume duplicate scan'
                          : 'Scan for duplicates'}
                      </span>
                    </button>
                  </>
                )
              )}
            </div>
          )}

          {/* Populated or filter-empty workspace (existing library groups stay reachable) */}
          {!review.isLoadingGroups && !review.groupsError && review.totalLibraryGroups > 0 && (
            <div className="duplicate-review-workspace">
              {/* Left Column: Duplicate Groups Master List with filter controls */}
              <aside className="duplicate-groups-sidebar" aria-label="Duplicate Groups List">
                <div className="groups-sidebar-header">
                  <div className="groups-count-title">
                    <Copy size={16} aria-hidden="true" />
                    <span>
                      {review.totalGroups} Duplicate {review.totalGroups === 1 ? 'Group' : 'Groups'}
                    </span>
                  </div>
                  <div className="groups-filter-row" role="group" aria-label="Filter groups">
                    {(['all', 'unreviewed', 'reviewed'] as const).map((filter) => (
                      <button
                        key={filter}
                        type="button"
                        className={`btn-filter ${review.groupsFilter === filter ? 'active' : ''}`}
                        onClick={() => review.setFilter(filter as DuplicateReviewFilter)}
                      >
                        {filter === 'all'
                          ? 'All'
                          : filter === 'unreviewed'
                            ? 'Unreviewed'
                            : 'Reviewed'}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="groups-list" role="list">
                  {review.groups.map((group) => {
                    const isSelected =
                      review.selectedGroup?.sha256 === group.sha256 &&
                      review.selectedGroup?.byteSize === group.byteSize

                    return (
                      <div
                        key={`${group.sha256}:${group.byteSize}`}
                        role="listitem"
                        className={`group-list-item ${isSelected ? 'selected' : ''}`}
                        onClick={() => handleSelectGroup(group)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            handleSelectGroup(group)
                          }
                        }}
                        tabIndex={0}
                        aria-current={isSelected ? 'true' : undefined}
                      >
                        <div className="group-item-top">
                          <span className="group-item-size">{formatBytes(group.byteSize)}</span>
                          <span className="group-item-count">{group.fileCount} copies</span>
                        </div>
                        <div className="group-item-hash" title={group.sha256}>
                          SHA-256: {group.sha256.substring(0, 12)}…
                        </div>
                        <div className="group-item-bottom">
                          {group.hasStaleDecision ? (
                            <span
                              className="badge badge-warning"
                              title="Group membership or content has changed"
                            >
                              Review outdated
                            </span>
                          ) : group.reviewStatus === 'reviewed' ? (
                            <span className="badge badge-success">Reviewed</span>
                          ) : (
                            <span className="badge badge-neutral">Unreviewed</span>
                          )}
                          {group.preferredLocationId && (
                            <span
                              className="badge badge-preferred"
                              title="Preferred location selected"
                            >
                              <Star size={10} aria-hidden="true" /> Preferred set
                            </span>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>

                {/* Groups Pagination */}
                {review.totalGroups > review.groupsLimit && (
                  <div className="pagination-bar">
                    <button
                      type="button"
                      className="btn btn-icon"
                      disabled={review.groupsOffset === 0}
                      onClick={() =>
                        review.changeGroupsPage(
                          Math.max(0, review.groupsOffset - review.groupsLimit)
                        )
                      }
                      aria-label="Previous Page"
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <span className="pagination-info">
                      {Math.floor(review.groupsOffset / review.groupsLimit) + 1} /{' '}
                      {Math.ceil(review.totalGroups / review.groupsLimit)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-icon"
                      disabled={review.groupsOffset + review.groupsLimit >= review.totalGroups}
                      onClick={() =>
                        review.changeGroupsPage(review.groupsOffset + review.groupsLimit)
                      }
                      aria-label="Next Page"
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                )}
              </aside>

              {/* Right Column: Group Details & Member Side-by-Side Review or Filter-Empty State */}
              <main className="duplicate-detail-panel" aria-label="Duplicate Group Details">
                {review.totalGroups === 0 ? (
                  <div
                    className="empty-state-card duplicates-empty"
                    role="status"
                    data-testid="exact-duplicates-empty-filter"
                  >
                    <div className="empty-icon-wrap" aria-hidden="true">
                      <CheckCircle size={28} />
                    </div>
                    {review.groupsFilter === 'reviewed' ? (
                      <>
                        <h3 className="empty-title">No reviewed duplicate groups yet</h3>
                        <p className="empty-description">
                          You haven’t marked any duplicate groups as reviewed yet.
                        </p>
                      </>
                    ) : (
                      <>
                        <h3 className="empty-title">All duplicate groups are reviewed</h3>
                        <p className="empty-description">No unreviewed duplicate groups remain.</p>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => review.setFilter('all')}
                    >
                      Show all groups
                    </button>
                  </div>
                ) : review.selectedGroup ? (
                  <>
                    <div className="group-detail-header">
                      <div className="group-header-info">
                        <h2 className="group-header-title">
                          Duplicate Group ({review.selectedGroup.fileCount} identical copies)
                        </h2>
                        <div className="group-facts-meta">
                          <span className="fact-item">
                            <strong>Content Size:</strong>{' '}
                            {formatBytes(review.selectedGroup.byteSize)} (
                            {review.selectedGroup.byteSize.toLocaleString()} bytes)
                          </span>
                          <span className="fact-item hash-fact">
                            <strong>Verified SHA-256:</strong>{' '}
                            <code>{review.selectedGroup.sha256}</code>
                          </span>
                        </div>
                      </div>

                      <div className="group-review-actions">
                        <button
                          type="button"
                          className={`btn ${review.selectedGroup.reviewStatus === 'reviewed' ? 'btn-secondary' : 'btn-primary'}`}
                          onClick={() => void handleToggleReviewed()}
                          disabled={isReviewActionDisabled}
                        >
                          <CheckCircle size={16} aria-hidden="true" />
                          <span>
                            {review.selectedGroup.reviewStatus === 'reviewed'
                              ? 'Mark as Unreviewed'
                              : 'Mark as Reviewed'}
                          </span>
                        </button>
                      </div>
                    </div>

                    {isGroupUnavailable && (
                      <div className="notice notice-warning" role="alert">
                        <AlertTriangle size={18} aria-hidden="true" />
                        <div>
                          <strong>Duplicate group no longer available</strong>
                          <p>
                            This group no longer contains two or more verified identical files. The
                            underlying files may have changed or been removed. Please refresh the
                            duplicate list.
                          </p>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void review.refresh()}
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                            <span>Refresh Groups</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {review.selectedGroup.hasStaleDecision && !isGroupUnavailable && (
                      <div className="notice notice-warning" role="alert">
                        <AlertTriangle size={18} aria-hidden="true" />
                        <div>
                          <strong>Review decision outdated</strong>
                          <p>
                            The files or content in this duplicate group have changed since it was
                            previously reviewed. The prior decision has been invalidated. Please
                            review the current members.
                          </p>
                        </div>
                      </div>
                    )}

                    {review.actionError && (
                      <div className="notice notice-error" role="alert">
                        <strong>Action Failed</strong>
                        <p>{review.actionError}</p>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void review.refresh()}
                        >
                          <RotateCcw size={14} aria-hidden="true" />
                          <span>Refresh Group</span>
                        </button>
                      </div>
                    )}

                    {/* Member Comparison Area */}
                    <div className="members-section">
                      <div className="members-section-header">
                        <h3>Identical Copies ({review.totalMembers})</h3>
                        {review.totalMembers > review.membersLimit && (
                          <span className="text-dim">
                            Showing {review.membersOffset + 1}–
                            {Math.min(
                              review.totalMembers,
                              review.membersOffset + review.membersLimit
                            )}{' '}
                            of {review.totalMembers}
                          </span>
                        )}
                      </div>

                      {review.isLoadingMembers && (
                        <div className="notice" role="status">
                          Loading file members…
                        </div>
                      )}

                      {review.membersError && (
                        <div className="notice notice-error" role="alert">
                          <strong>Failed to load duplicate group members</strong>
                          <p>{review.membersError}</p>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() =>
                              review.selectedGroup && void review.selectGroup(review.selectedGroup)
                            }
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                            <span>Retry</span>
                          </button>
                        </div>
                      )}

                      {!review.isLoadingMembers && !review.membersError && !isGroupUnavailable && (
                        <div className="members-grid">
                          {review.members.map((member) => {
                            const isMemberPreferred =
                              review.selectedGroup?.preferredLocationId === member.fileLocationId
                            return (
                              <div
                                key={member.fileLocationId}
                                className={`member-card ${isMemberPreferred ? 'is-preferred-card' : ''}`}
                              >
                                <div className="member-card-header">
                                  <div className="member-filename" title={member.fileName}>
                                    {member.fileName}
                                  </div>
                                  <div className="member-actions">
                                    {isMemberPreferred ? (
                                      <div className="preferred-badge-group">
                                        <span className="preferred-badge">
                                          <Star size={14} fill="currentColor" aria-hidden="true" />{' '}
                                          Preferred Location
                                        </span>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-sm"
                                          onClick={() => void handleClearPreferred()}
                                          disabled={isReviewActionDisabled}
                                          aria-label={`Clear preferred location: ${member.fileName}`}
                                        >
                                          <span>Clear</span>
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() =>
                                          void handleSetPreferred(member.fileLocationId)
                                        }
                                        disabled={isReviewActionDisabled}
                                        aria-label={`Set as preferred: ${member.fileName}`}
                                      >
                                        <Star size={14} aria-hidden="true" />
                                        <span>Set as Preferred</span>
                                      </button>
                                    )}
                                  </div>
                                </div>

                                <div className="member-facts-list">
                                  <div className="fact-row">
                                    <span className="fact-label">Absolute Path:</span>
                                    <span
                                      className="fact-value path-value"
                                      title={member.originalPath}
                                    >
                                      {member.originalPath}
                                    </span>
                                  </div>

                                  <div className="fact-row">
                                    <span className="fact-label">Byte Size:</span>
                                    <span className="fact-value">
                                      {formatBytes(member.byteSize)} (
                                      {member.byteSize.toLocaleString()} bytes)
                                    </span>
                                  </div>

                                  <div className="fact-row">
                                    <span className="fact-label">Filesystem Created:</span>
                                    <span className="fact-value">
                                      {formatDate(member.filesystemBirthtimeMs)}
                                    </span>
                                  </div>

                                  <div className="fact-row">
                                    <span className="fact-label">Filesystem Modified:</span>
                                    <span className="fact-value">
                                      {formatDate(member.filesystemMtimeMs)}
                                    </span>
                                  </div>

                                  <div className="fact-row">
                                    <span className="fact-label">Inferred Capture:</span>
                                    <span className="fact-value">
                                      {member.inferredCaptureTimeMs
                                        ? `${formatDate(member.inferredCaptureTimeMs)} (Inferred)`
                                        : 'None'}
                                    </span>
                                  </div>

                                  <div className="fact-divider" />

                                  <div className="fact-row provenance-row">
                                    <span className="fact-label">Hash Provenance:</span>
                                    <span className="fact-value">
                                      Observation #{member.hashObservationId} (Verified:{' '}
                                      {formatDate(member.activeHashVerifiedAtMs)})
                                    </span>
                                  </div>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )}

                      {/* Members Pagination if > limit */}
                      {review.totalMembers > review.membersLimit && !isGroupUnavailable && (
                        <div className="pagination-bar members-pagination">
                          <button
                            type="button"
                            className="btn btn-icon"
                            disabled={review.membersOffset === 0}
                            onClick={() =>
                              review.changeMembersPage(
                                Math.max(0, review.membersOffset - review.membersLimit)
                              )
                            }
                            aria-label="Previous Members Page"
                          >
                            <ChevronLeft size={16} />
                          </button>
                          <span className="pagination-info">
                            Page {Math.floor(review.membersOffset / review.membersLimit) + 1} of{' '}
                            {Math.ceil(review.totalMembers / review.membersLimit)}
                          </span>
                          <button
                            type="button"
                            className="btn btn-icon"
                            disabled={
                              review.membersOffset + review.membersLimit >= review.totalMembers
                            }
                            onClick={() =>
                              review.changeMembersPage(review.membersOffset + review.membersLimit)
                            }
                            aria-label="Next Members Page"
                          >
                            <ChevronRight size={16} />
                          </button>
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="no-selection-placeholder">
                    <p>Select a duplicate group from the list to review copies.</p>
                  </div>
                )}
              </main>
            </div>
          )}

          <details className="review-details-disclosure" data-testid="duplicates-technical-details">
            <summary>Details</summary>
            <div className="review-details-body">
              <p className="operations-subtitle">
                Exact duplicate matching checks verified byte sizes and SHA-256 file hashes computed
                during read-only folder scans.{' '}
                {review.unhashedFileCount > 0
                  ? `${review.unhashedFileCount.toLocaleString()} cataloged ${review.unhashedFileCount === 1 ? 'file still needs' : 'files still need'} SHA-256 verification.`
                  : 'All cataloged files have verified SHA-256 hashes.'}{' '}
                Original source files are never altered or deleted automatically.
              </p>
              <section
                className="distinct-operations-card"
                aria-labelledby="distinct-operations-title"
              >
                <div className="operations-header">
                  <Info size={18} className="info-icon" aria-hidden="true" />
                  <h3 id="distinct-operations-title">Operations Policy &amp; Boundaries</h3>
                </div>
                <div className="operations-grid">
                  <div className="operation-item">
                    <strong>1. Catalog-Index Removal</strong>
                    <p>Removes the catalog index entry. Source files remain untouched on disk.</p>
                  </div>
                  <div className="operation-item">
                    <strong>2. Vault-Copy Deletion</strong>
                    <p>Deletes a managed copy inside vault storage.</p>
                  </div>
                  <div className="operation-item">
                    <strong>3. Original-Source Deletion</strong>
                    <p>Personal Vault never automatically deletes original source files on disk.</p>
                  </div>
                </div>
              </section>
            </div>
          </details>
        </>
      )}
    </div>
  )
}
