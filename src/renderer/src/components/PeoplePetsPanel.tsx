import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Merge,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Search,
  Sparkles,
  Undo2,
  Users,
  X
} from 'lucide-react'
import type {
  BirthdayPrecision,
  BirthdaySpec,
  IdentityFilter,
  IdentityKind,
  IdentitySummaryDto,
  PeopleAttentionItemDto
} from '../../../shared/validation/people-ipc-schemas'
import { usePeoplePets } from '../hooks/usePeoplePets'
import { PortalMenuPopover } from './PortalMenuPopover'
import {
  consumerPhaseClass,
  consumerPhaseLabel,
  describeProcessingFileError,
  type ConsumerJobPhase
} from '../utils/processing-errors'
import { DuplicateNameDialog } from './people/DuplicateNameDialog'
import { GuidedNamingModal } from './people/GuidedNamingModal'
import { IdentityCorrectionModal } from './people/IdentityCorrectionModal'
import { IdentityDetailView } from './people/IdentityDetailView'
import { PeopleCard } from './people/PeopleCard'
import {
  formatContextualSubtitle,
  lookupDuplicateNamedIdentity,
  SPECIES_PRESETS
} from './people/people-utils'

export interface PeoplePetsPanelProps {
  readonly sourceCount: number
  readonly onSelectFolders?: () => void
  readonly requestedIdentityId?: string | null
  readonly requestedIdentitySeq?: number
  readonly backToOriginLabel?: string | null
  readonly onBackToOrigin?: () => void
  readonly onDataChanged?: () => void
  readonly onFavoriteUpdated?: (fileLocationId: number, isFavorite: boolean) => void
  readonly onSearchInPhotos?: (identity: {
    identityId: string
    displayName: string
    kind: 'person' | 'pet'
    species: string
  }) => void
}

interface PendingDuplicateResolution {
  readonly proposedName: string
  readonly sourceIdentity: IdentitySummaryDto
  readonly existingIdentity: IdentitySummaryDto
  readonly resolve: (saved: boolean) => void
  readonly combineLabel?: string
  readonly keepSeparateLabel?: string
  readonly sourceHeading?: string
  readonly onCombine?: () => Promise<boolean>
  readonly onKeepSeparate?: () => Promise<boolean>
}

export function PeoplePetsPanel({
  sourceCount,
  onSelectFolders,
  requestedIdentityId = null,
  requestedIdentitySeq = 0,
  backToOriginLabel = null,
  onBackToOrigin,
  onDataChanged,
  onFavoriteUpdated,
  onSearchInPhotos
}: PeoplePetsPanelProps): ReactElement {
  const {
    identities,
    counts,
    filter,
    searchQuery,
    includeHidden,
    loading,
    error,
    notice,
    canUndo,
    selectedIdentity,
    datedPhotos,
    unknownDatePhotos,
    totalDatedCount,
    totalUnknownDateCount,
    sortOrder,
    confirmedOnly,
    photosLoading,
    reviewItems,
    modelStatus,
    recognitionProgress,
    setFilter,
    setSearchQuery,
    setIncludeHidden,
    setSortOrder,
    setConfirmedOnly,
    refreshAll,
    selectIdentity,
    createIdentity,
    updateIdentity,
    addRelationship,
    removeRelationship,
    assignObservation,
    bulkConfirmObservations,
    mergeIdentities,
    reclassifyIdentity,
    splitObservations,
    deleteIdentity,
    setPhotoUserDate,
    undoLastAction,
    downloadModels,
    importModelsFromFolder,
    cancelModelDownload,
    setExecutionProvider,
    startRecognition,
    pauseRecognition,
    resumeRecognition,
    cancelRecognition,
    clearNotice,
    clearError
  } = usePeoplePets({ onDataChanged })

  const [enteredWorkspace, setEnteredWorkspace] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showManageMenu, setShowManageMenu] = useState(false)
  const manageMenuRef = useRef<HTMLDivElement | null>(null)
  const manageBtnRef = useRef<HTMLButtonElement | null>(null)
  const [showAttentionList, setShowAttentionList] = useState(false)
  const [attentionItems, setAttentionItems] = useState<readonly PeopleAttentionItemDto[]>([])
  const [attentionTotalCount, setAttentionTotalCount] = useState(0)
  const [attentionLoading, setAttentionLoading] = useState(false)
  const [mergeReviewState, setMergeReviewState] = useState<{
    source: IdentitySummaryDto
    targetId: string
  } | null>(null)

  // Guided naming session state
  const [guidedQueue, setGuidedQueue] = useState<readonly IdentitySummaryDto[] | null>(null)

  // Duplicate name confirmation dialog state
  const [pendingDuplicate, setPendingDuplicate] = useState<PendingDuplicateResolution | null>(null)

  // Create new profile form state
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [createKind, setCreateKind] = useState<IdentityKind>('person')
  const [createSpecies, setCreateSpecies] = useState('dog')
  const [createName, setCreateName] = useState('')
  const [createBirthdayPrecision, setCreateBirthdayPrecision] =
    useState<BirthdayPrecision>('unknown')
  const [createBirthdayIso, setCreateBirthdayIso] = useState('')
  const [createBirthdayYear, setCreateBirthdayYear] = useState('')

  // Selection for Merge
  const [mergeMode, setMergeMode] = useState(false)
  const [mergeSelectedIds, setMergeSelectedIds] = useState<readonly string[]>([])

  useEffect(() => {
    if (!requestedIdentityId) return
    void selectIdentity(requestedIdentityId)
    if (typeof window.api?.markIdentityViewed === 'function') {
      void window.api.markIdentityViewed(requestedIdentityId)
    }
  }, [requestedIdentityId, requestedIdentitySeq, selectIdentity])

  const closeManageMenu = useCallback((restoreFocus = false) => {
    setShowManageMenu(false)
    if (restoreFocus) {
      manageBtnRef.current?.focus()
    }
  }, [])

  const loadAttentionItems = useCallback(async () => {
    if (typeof window.api?.getPeopleAttentionItems !== 'function') return
    setAttentionLoading(true)
    try {
      const res = await window.api.getPeopleAttentionItems({ limit: 100, offset: 0 })
      setAttentionItems(res.items)
      setAttentionTotalCount(res.totalCount)
    } catch {
      // Keep UI calm if unavailable
    } finally {
      setAttentionLoading(false)
    }
  }, [])

  const handleGetStarted = async (): Promise<void> => {
    setEnteredWorkspace(true)
    if (sourceCount === 0) {
      return
    }
    if (modelStatus?.state === 'ready' && modelStatus.humanReady && modelStatus.petReady) {
      await startRecognition('all')
    } else {
      const status = await downloadModels()
      if (status?.state === 'ready' && status.humanReady && status.petReady) {
        await startRecognition('all')
      }
    }
  }

  const handleStartGuidedNaming = async (): Promise<void> => {
    let candidates: readonly IdentitySummaryDto[] = identities.filter((i) => !i.isNamed)
    if ((filter !== 'everyone' && filter !== 'unnamed') || searchQuery.trim()) {
      if (window.api?.listIdentities) {
        try {
          const res = await window.api.listIdentities({
            filter: 'unnamed',
            includeHidden: false,
            limit: 200
          })
          candidates = res.items
        } catch {
          // fall back to current filtered items
        }
      }
    }
    if (candidates.length > 0) {
      setGuidedQueue(candidates)
    }
  }

  const handleSubmitName = useCallback(
    async (identity: IdentitySummaryDto, rawName: string): Promise<boolean> => {
      const cleanName = rawName.trim().replace(/\s+/g, ' ')
      if (!cleanName) return false

      const duplicate = await lookupDuplicateNamedIdentity(
        identities,
        cleanName,
        identity.id,
        identity.kind
      )
      if (duplicate) {
        return new Promise<boolean>((resolve) => {
          setPendingDuplicate({
            proposedName: cleanName,
            sourceIdentity: identity,
            existingIdentity: duplicate,
            resolve
          })
        })
      }

      const res = await updateIdentity({
        identityId: identity.id,
        displayName: cleanName
      })
      return Boolean(res?.success)
    },
    [identities, updateIdentity]
  )

  const handleCreateSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const parsedYear = createBirthdayYear.trim()
      ? Number.parseInt(createBirthdayYear.trim(), 10)
      : null
    const validYear =
      parsedYear !== null &&
      Number.isInteger(parsedYear) &&
      parsedYear >= 1800 &&
      parsedYear <= 2100
        ? parsedYear
        : null
    const birthday: BirthdaySpec =
      createBirthdayPrecision === 'exact' || createBirthdayPrecision === 'approximate'
        ? {
            precision: createBirthdayPrecision,
            isoDate: createBirthdayIso.trim() || null
          }
        : createBirthdayPrecision === 'year'
          ? {
              precision: 'year',
              year: validYear
            }
          : { precision: 'unknown' }

    const cleanName = createName.trim().replace(/\s+/g, ' ')
    const species = createKind === 'person' ? 'human' : createSpecies.trim() || 'pet'

    const performCreate = async (): Promise<boolean> => {
      const res = await createIdentity({
        kind: createKind,
        species,
        displayName: cleanName || null,
        birthday
      })
      if (res?.success) {
        setShowCreateForm(false)
        setCreateName('')
        setCreateBirthdayIso('')
        setCreateBirthdayYear('')
        setEnteredWorkspace(true)
        if (res.identity) {
          await selectIdentity(res.identity.id)
        }
      }
      return Boolean(res?.success)
    }

    if (cleanName) {
      const duplicate = await lookupDuplicateNamedIdentity(identities, cleanName, '', createKind)
      if (duplicate) {
        const now = Date.now()
        const newProfilePreview: IdentitySummaryDto = {
          id: '__new__',
          kind: createKind,
          species,
          displayName: cleanName,
          isNamed: true,
          birthday,
          deathDateIso: null,
          preferredObservationId: null,
          preferredFileLocationId: null,
          preferredBbox: null,
          recognitionEnabled: true,
          isHidden: false,
          isIgnoredUnknown: false,
          isPinned: false,
          lastViewedAtMs: null,
          photoCount: 0,
          confirmedCount: 0,
          needsReviewCount: 0,
          earliestCaptureDate: null,
          latestCaptureDate: null,
          createdAtMs: now,
          updatedAtMs: now
        }
        setPendingDuplicate({
          proposedName: cleanName,
          sourceIdentity: newProfilePreview,
          existingIdentity: duplicate,
          sourceHeading: 'New profile',
          combineLabel: 'Open existing profile instead',
          keepSeparateLabel: 'Create separate profile',
          resolve: () => {},
          onCombine: async () => {
            setShowCreateForm(false)
            setCreateName('')
            setCreateBirthdayIso('')
            setCreateBirthdayYear('')
            setEnteredWorkspace(true)
            await selectIdentity(duplicate.id)
            return true
          },
          onKeepSeparate: performCreate
        })
        return
      }
    }

    await performCreate()
  }

  const toggleMergeSelection = (id: string): void => {
    setMergeSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    )
  }

  const handleConfirmMergeSelected = async (): Promise<void> => {
    if (mergeSelectedIds.length < 2) return
    const targetId = mergeSelectedIds[0]
    const sourceId = mergeSelectedIds[1]
    const source = identities.find((i) => i.id === sourceId)
    if (!targetId || !source) return
    setMergeReviewState({ source, targetId })
  }

  const isIntroMode =
    !enteredWorkspace &&
    !selectedIdentity &&
    identities.length === 0 &&
    counts.everyone === 0 &&
    !showCreateForm &&
    (!recognitionProgress ||
      (recognitionProgress.status === 'idle' &&
        recognitionProgress.coverageAnalyzed === 0 &&
        recognitionProgress.totalPhotos === 0))

  const renderStatusNotices = (): ReactElement => (
    <>
      {error && (
        <div className="notice notice-error" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="btn-link" onClick={clearError}>
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div className="notice people-notice-bar" role="status" data-testid="people-notice-bar">
          <span>{notice}</span>
          <div className="people-notice-actions">
            {canUndo && (
              <button
                type="button"
                className="btn-link"
                data-testid="people-notice-undo-btn"
                onClick={() => void undoLastAction()}
              >
                Undo
              </button>
            )}
            <button type="button" className="btn-link" onClick={clearNotice}>
              Dismiss
            </button>
          </div>
        </div>
      )}
    </>
  )

  const renderProgressAndSetupBanner = (): ReactElement | null => {
    const prog = recognitionProgress
    const isDownloading = modelStatus?.state === 'downloading' || modelStatus?.state === 'verifying'
    const isModelError = modelStatus?.state === 'error'
    const isRunning = prog?.status === 'running'
    const isPaused = prog?.status === 'paused' || prog?.status === 'interrupted'
    const isFailed = prog?.status === 'failed'
    const isCompleted = prog?.status === 'completed'

    if (
      !isDownloading &&
      !isModelError &&
      !isRunning &&
      !isPaused &&
      !isFailed &&
      !(isCompleted && (prog.unsupportedPhotos > 0 || prog.failedPhotos > 0))
    ) {
      return null
    }

    const totalMb = modelStatus ? Math.round(modelStatus.totalBytes / (1024 * 1024)) : 157
    const doneMb = modelStatus ? Math.round(modelStatus.downloadedBytes / (1024 * 1024)) : 0

    return (
      <div className="people-status-banner" data-testid="people-status-banner" role="status">
        {isDownloading && (
          <div className="people-banner-row">
            <div>
              <strong>
                {modelStatus.state === 'verifying'
                  ? 'Checking downloaded recognition tools…'
                  : 'Setting up private recognition on this computer…'}
              </strong>
              <p className="sub-text">
                {doneMb} MB of {totalMb} MB downloaded. Nothing leaves your computer.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void cancelModelDownload()}
            >
              Cancel setup
            </button>
          </div>
        )}

        {isModelError && (
          <div className="people-banner-row people-banner-warning">
            <div>
              <strong>Automatic setup could not finish</strong>
              <p className="sub-text">
                {modelStatus.error ??
                  'Check your internet connection and try again, or choose setup files saved on this computer.'}
              </p>
            </div>
            <div className="people-banner-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void downloadModels()}
              >
                Try again
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void importModelsFromFolder()}
              >
                Import from folder
              </button>
            </div>
          </div>
        )}

        {isRunning && prog && (
          <div className="people-banner-row">
            <div>
              <strong>Looking for people and pets</strong>
              <p className="sub-text" data-testid="people-progress-text">
                Analyzed {prog.processedPhotos.toLocaleString()} of{' '}
                {prog.totalPhotos.toLocaleString()} photos
                {prog.detectedFaces + prog.detectedPets > 0
                  ? ` · Found ${prog.detectedFaces} face${prog.detectedFaces === 1 ? '' : 's'} and ${prog.detectedPets} pet${prog.detectedPets === 1 ? '' : 's'}`
                  : ''}
              </p>
            </div>
            <div className="people-banner-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void pauseRecognition()}
              >
                <Pause size={14} aria-hidden="true" />
                <span>Pause</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void cancelRecognition()}
              >
                <X size={14} aria-hidden="true" />
                <span>Stop</span>
              </button>
            </div>
          </div>
        )}

        {isPaused && prog && (
          <div className="people-banner-row">
            <div>
              <strong>
                {prog.status === 'interrupted'
                  ? 'Recognition was interrupted'
                  : 'Looking for people and pets is paused'}
              </strong>
              <p className="sub-text">
                Analyzed {prog.processedPhotos.toLocaleString()} of{' '}
                {prog.totalPhotos.toLocaleString()} photos so far. Your already identified photos
                remain ready to browse.
              </p>
            </div>
            <div className="people-banner-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void resumeRecognition()}
              >
                <Play size={14} aria-hidden="true" />
                <span>Resume</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void cancelRecognition()}
              >
                <span>Cancel</span>
              </button>
            </div>
          </div>
        )}

        {isFailed && prog && (
          <div className="people-banner-row people-banner-warning">
            <div>
              <strong>People &amp; Pets analysis stopped</strong>
              <p className="sub-text">
                {prog.errorMessage ??
                  'Some photos could not be analyzed cleanly. You can resume safely from where it left off.'}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void startRecognition('incremental')}
            >
              Try again
            </button>
          </div>
        )}

        {isCompleted &&
          prog &&
          (prog.unsupportedPhotos > 0 || prog.failedPhotos > 0) &&
          (() => {
            const phase: ConsumerJobPhase = 'completed_with_exceptions'
            const totalChecked = prog.coverageTotalEligible || prog.totalPhotos
            const readyCount = Math.max(0, prog.coverageAnalyzed)
            const attentionTotal = prog.unsupportedPhotos + prog.failedPhotos
            return (
              <div className="people-banner-col" data-testid="people-exceptions-summary">
                <div className="people-banner-row">
                  <div>
                    <div className="pv-status-title-row">
                      <strong>People &amp; Pets</strong>
                      <span className={consumerPhaseClass(phase)}>{consumerPhaseLabel(phase)}</span>
                    </div>
                    <p className="sub-text">
                      {readyCount.toLocaleString()} of {totalChecked.toLocaleString()} photos have
                      been checked for people and pets.
                    </p>
                    <p className="sub-text">
                      {attentionTotal.toLocaleString()} {attentionTotal === 1 ? 'file' : 'files'}{' '}
                      couldn&apos;t be checked
                      {prog.failedPhotos > 0
                        ? ` (${prog.failedPhotos.toLocaleString()} unreadable or damaged`
                        : ' ('}
                      {prog.failedPhotos > 0 && prog.unsupportedPhotos > 0 ? ', ' : ''}
                      {prog.unsupportedPhotos > 0
                        ? `${prog.unsupportedPhotos.toLocaleString()} unsupported or too small`
                        : ''}
                      ). You can still tag photos by hand and keep browsing. Retrying is optional.
                    </p>
                  </div>
                  <div className="people-banner-actions">
                    {prog.failedPhotos > 0 && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="people-retry-failed-btn"
                        onClick={() => void startRecognition('incremental')}
                      >
                        Retry failed photos
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      data-testid="people-view-affected-btn"
                      aria-expanded={showAttentionList}
                      onClick={() => {
                        const next = !showAttentionList
                        setShowAttentionList(next)
                        if (next) void loadAttentionItems()
                      }}
                    >
                      {showAttentionList ? 'Hide affected photos' : 'View affected photos'}
                    </button>
                  </div>
                </div>
                {showAttentionList && (
                  <div className="attention-files-body" data-testid="people-attention-list">
                    {attentionLoading ? (
                      <p className="sub-text">Loading affected photos…</p>
                    ) : attentionItems.length > 0 ? (
                      <ul className="attention-files-ul">
                        {attentionItems.map((item) => (
                          <li key={item.fileLocationId} className="attention-file-row">
                            <div>
                              <strong title={item.originalPath}>{item.fileName}</strong>{' '}
                              <span className="attention-file-status">
                                ({item.status === 'unsupported' ? 'Unsupported' : 'Could not open'})
                              </span>
                            </div>
                            <div className="metadata-warning-inline">
                              {describeProcessingFileError(item.errorCode, item.errorMessage)}
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="sub-text">No affected photos remain to inspect.</p>
                    )}
                    {attentionTotalCount > attentionItems.length && (
                      <p className="sub-text">
                        Showing {attentionItems.length} of {attentionTotalCount.toLocaleString()}{' '}
                        files.
                      </p>
                    )}
                  </div>
                )}
              </div>
            )
          })()}
      </div>
    )
  }

  const renderAdvancedDetails = (): ReactElement => (
    <div className="people-advanced-box" data-testid="people-advanced-panel">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-expanded={showAdvanced}
        data-testid="people-advanced-toggle"
        onClick={() => setShowAdvanced((v) => !v)}
      >
        {showAdvanced ? (
          <ChevronUp size={14} aria-hidden="true" />
        ) : (
          <ChevronDown size={14} aria-hidden="true" />
        )}
        <span>Advanced details</span>
      </button>

      {showAdvanced && (
        <div className="people-advanced-content">
          <p className="sub-text">
            {modelStatus?.details.humanModelLabel ??
              'Face Detection (YuNet) + Face Recognition (SFace)'}
            <br />
            {modelStatus?.details.petModelLabel ??
              'Animal Detection (RT-DETR) + Pet Features (DINOv2)'}
          </p>
          <p className="sub-text">
            {modelStatus?.details.experimentalPetNote ??
              'Pet recognition uses conservative matching for similar-looking dogs and routes uncertain matches to review.'}
          </p>
          {recognitionProgress && (
            <p className="sub-text">
              Coverage: {recognitionProgress.coverageAnalyzed} of{' '}
              {recognitionProgress.coverageTotalEligible} eligible photos checked
              {recognitionProgress.executionProviderUsed
                ? ` · Active processor: ${recognitionProgress.executionProviderUsed}`
                : ''}
            </p>
          )}
          <div className="people-advanced-controls">
            <label className="people-inline-label">
              <span>Processing device:</span>
              <select
                value={modelStatus?.executionProvider ?? 'auto'}
                onChange={(e) =>
                  void setExecutionProvider(e.target.value as 'auto' | 'dml' | 'cpu')
                }
              >
                <option value="auto">Auto (GPU if available, else CPU)</option>
                <option value="dml">Windows GPU (DirectML)</option>
                <option value="cpu">CPU only</option>
              </select>
            </label>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void importModelsFromFolder()}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>Import local model folder</span>
            </button>
            {modelStatus?.state === 'ready' && sourceCount > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void startRecognition('incremental')}
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>Check new photos now</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )

  const renderDuplicateDialog = (): ReactElement | null => {
    if (!pendingDuplicate) return null
    const currentDup = pendingDuplicate
    return (
      <DuplicateNameDialog
        proposedName={currentDup.proposedName}
        sourceIdentity={currentDup.sourceIdentity}
        existingIdentity={currentDup.existingIdentity}
        combineLabel={currentDup.combineLabel}
        keepSeparateLabel={currentDup.keepSeparateLabel}
        sourceHeading={currentDup.sourceHeading}
        onCombine={async () => {
          const ok = currentDup.onCombine
            ? await currentDup.onCombine()
            : Boolean(
                (
                  await mergeIdentities({
                    sourceIdentityId: currentDup.sourceIdentity.id,
                    targetIdentityId: currentDup.existingIdentity.id
                  })
                )?.success
              )
          setPendingDuplicate(null)
          currentDup.resolve(ok)
        }}
        onKeepSeparate={async () => {
          const ok = currentDup.onKeepSeparate
            ? await currentDup.onKeepSeparate()
            : Boolean(
                (
                  await updateIdentity({
                    identityId: currentDup.sourceIdentity.id,
                    displayName: currentDup.proposedName
                  })
                )?.success
              )
          setPendingDuplicate(null)
          currentDup.resolve(ok)
        }}
        onCancel={() => {
          setPendingDuplicate(null)
          currentDup.resolve(false)
        }}
      />
    )
  }

  if (selectedIdentity) {
    return (
      <section className="people-panel" aria-label="People and Pets">
        {backToOriginLabel && onBackToOrigin && (
          <div className="subview-back-bar">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="people-back-to-origin-btn"
              onClick={onBackToOrigin}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{backToOriginLabel}</span>
            </button>
          </div>
        )}
        {renderStatusNotices()}
        {renderProgressAndSetupBanner()}
        <IdentityDetailView
          key={selectedIdentity.id}
          detail={selectedIdentity}
          allIdentities={identities}
          datedPhotos={datedPhotos}
          unknownDatePhotos={unknownDatePhotos}
          totalDatedCount={totalDatedCount}
          totalUnknownDateCount={totalUnknownDateCount}
          sortOrder={sortOrder}
          confirmedOnly={confirmedOnly}
          photosLoading={photosLoading}
          reviewItems={reviewItems}
          canUndo={canUndo}
          onBack={() => void selectIdentity(null)}
          onUndo={undoLastAction}
          onRefreshAll={async () => {
            await refreshAll()
            onDataChanged?.()
          }}
          onFavoriteUpdated={onFavoriteUpdated}
          onSearchInPhotos={onSearchInPhotos}
          onSetSortOrder={setSortOrder}
          onSetConfirmedOnly={setConfirmedOnly}
          onSubmitName={handleSubmitName}
          onUpdateIdentity={updateIdentity}
          onAddRelationship={addRelationship}
          onRemoveRelationship={removeRelationship}
          onAssignObservation={assignObservation}
          onBulkConfirmObservations={bulkConfirmObservations}
          onMergeIdentities={mergeIdentities}
          onReclassifyIdentity={reclassifyIdentity}
          onOpenIdentity={(id) => void selectIdentity(id)}
          onSplitObservations={splitObservations}
          onDeleteIdentity={deleteIdentity}
          onSetPhotoUserDate={setPhotoUserDate}
        />
        {renderDuplicateDialog()}
      </section>
    )
  }

  const hasUnnamed = counts.unnamed > 0
  const showStartNaming = hasUnnamed && recognitionProgress?.status !== 'running'

  const filterTabs: Array<{ readonly id: IdentityFilter; readonly label: string }> = [
    { id: 'everyone', label: `Everyone (${counts.everyone})` },
    { id: 'people', label: `People (${counts.people})` },
    { id: 'pets', label: `Pets (${counts.pets})` },
    { id: 'unnamed', label: `Unnamed (${counts.unnamed})` }
  ]
  if (counts.needsReview > 0 || filter === 'needs_review') {
    filterTabs.push({ id: 'needs_review', label: `Needs review (${counts.needsReview})` })
  }

  return (
    <section className="people-panel" aria-label="People and Pets">
      {renderStatusNotices()}
      {renderProgressAndSetupBanner()}

      {isIntroMode ? (
        <div className="people-intro-container">
          <div className="people-intro-card" data-testid="people-intro-card">
            <div className="empty-icon-wrap" aria-hidden="true">
              <Users size={26} />
            </div>
            <h2>Find people and pets in your photos</h2>
            <p className="empty-description">
              Personal Vault can group photos of the same person or pet. Your photos and recognition
              information stay on this computer.
            </p>

            {sourceCount === 0 && (
              <p className="people-intro-note">
                First, choose the photo folders you want Personal Vault to check.
              </p>
            )}

            <div className="people-intro-actions">
              {sourceCount === 0 && onSelectFolders ? (
                <button type="button" className="btn btn-primary" onClick={onSelectFolders}>
                  Choose photo folders
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="people-get-started-btn"
                    onClick={() => void handleGetStarted()}
                  >
                    Get started
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    data-testid="people-manual-create-intro-btn"
                    onClick={() => {
                      setEnteredWorkspace(true)
                      setShowCreateForm(true)
                    }}
                  >
                    Create a new profile
                  </button>
                </>
              )}
            </div>

            {renderAdvancedDetails()}
          </div>
        </div>
      ) : (
        <>
          <header className="people-header">
            <div className="people-header-title">
              <h2>People &amp; Pets</h2>
              <p className="sub-text" data-testid="people-header-subtitle">
                {formatContextualSubtitle(counts)}
              </p>
            </div>

            <div className="people-header-actions">
              {canUndo && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="people-undo-btn"
                  onClick={() => void undoLastAction()}
                >
                  <Undo2 size={14} aria-hidden="true" />
                  <span>Undo</span>
                </button>
              )}

              {showStartNaming && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="people-start-naming-btn"
                  onClick={() => void handleStartGuidedNaming()}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>Start naming</span>
                </button>
              )}

              {!showStartNaming && sourceCount > 0 && recognitionProgress?.status !== 'running' && (
                <button
                  type="button"
                  className={
                    identities.length > 0 ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'
                  }
                  data-testid="people-scan-photos-btn"
                  onClick={() => void handleGetStarted()}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>
                    {identities.length > 0
                      ? 'Find more people & pets'
                      : modelStatus?.state === 'ready'
                        ? 'Look for people & pets'
                        : 'Get started'}
                  </span>
                </button>
              )}

              {mergeMode && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setMergeMode(false)
                    setMergeSelectedIds([])
                  }}
                >
                  Cancel merge
                </button>
              )}

              <div className="people-manage-menu-wrap" ref={manageMenuRef}>
                <button
                  ref={manageBtnRef}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  aria-expanded={showManageMenu}
                  aria-haspopup="menu"
                  data-testid="people-manage-menu-btn"
                  onClick={() => setShowManageMenu((v) => !v)}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                  <span>Manage</span>
                </button>

                <PortalMenuPopover
                  open={showManageMenu}
                  triggerRef={manageBtnRef}
                  wrapperRef={manageMenuRef}
                  onClose={closeManageMenu}
                  className="people-manage-dropdown"
                  ariaLabel="Manage People and Pets"
                  gapPx={6}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="people-manage-item"
                    data-testid="people-add-profile-btn"
                    onClick={() => {
                      setShowCreateForm((v) => !v)
                      setShowManageMenu(false)
                    }}
                  >
                    <Plus size={14} aria-hidden="true" />
                    <span>Create a new profile</span>
                  </button>

                  {identities.length >= 2 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="people-manage-item"
                      data-testid="people-merge-mode-btn"
                      onClick={() => {
                        setMergeMode((v) => !v)
                        setMergeSelectedIds([])
                        setShowManageMenu(false)
                      }}
                    >
                      <Merge size={14} aria-hidden="true" />
                      <span>{mergeMode ? 'Cancel merge' : 'Merge groups'}</span>
                    </button>
                  )}

                  {showStartNaming && sourceCount > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="people-manage-item"
                      data-testid="people-scan-photos-btn"
                      onClick={() => {
                        setShowManageMenu(false)
                        void handleGetStarted()
                      }}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      <span>
                        {modelStatus?.state === 'ready'
                          ? 'Look for people & pets again'
                          : 'Set up automatic recognition'}
                      </span>
                    </button>
                  )}
                </PortalMenuPopover>
              </div>
            </div>
          </header>

          {mergeMode && (
            <div className="people-merge-bar" role="status">
              <span>
                Select two or more profiles below to combine them into the first selected profile (
                {mergeSelectedIds.length} selected).
              </span>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={mergeSelectedIds.length < 2}
                onClick={() => void handleConfirmMergeSelected()}
              >
                Combine {mergeSelectedIds.length} profiles
              </button>
            </div>
          )}

          {showCreateForm && (
            <form
              className="people-editor-card"
              data-testid="people-create-form"
              onSubmit={(e) => void handleCreateSubmit(e)}
            >
              <div>
                <h3>Create a new profile</h3>
                <p className="sub-text">
                  Use this to create a profile for someone Personal Vault hasn&apos;t already found
                  in your photos.
                </p>
              </div>
              <div className="people-form-grid">
                <label>
                  <span>Type</span>
                  <select
                    value={createKind}
                    onChange={(e) => setCreateKind(e.target.value as IdentityKind)}
                  >
                    <option value="person">Person</option>
                    <option value="pet">Pet / Animal</option>
                  </select>
                </label>

                {createKind === 'pet' && (
                  <label>
                    <span>Animal</span>
                    <input
                      type="text"
                      list="people-create-species-list"
                      value={createSpecies}
                      onChange={(e) => setCreateSpecies(e.target.value)}
                      placeholder="dog, cat, rabbit…"
                    />
                    <datalist id="people-create-species-list">
                      {SPECIES_PRESETS.map((sp) => (
                        <option key={sp} value={sp} />
                      ))}
                    </datalist>
                  </label>
                )}

                <label>
                  <span>Name (or leave blank if unknown)</span>
                  <input
                    type="text"
                    maxLength={120}
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                    placeholder={createKind === 'pet' ? 'e.g., Dobby' : 'e.g., Alexandria'}
                  />
                </label>

                <label>
                  <span>Birthday</span>
                  <select
                    value={createBirthdayPrecision}
                    onChange={(e) =>
                      setCreateBirthdayPrecision(e.target.value as BirthdayPrecision)
                    }
                  >
                    <option value="unknown">Unknown</option>
                    <option value="exact">Exact date</option>
                    <option value="approximate">Approximate date</option>
                    <option value="year">Birth year only</option>
                  </select>
                </label>

                {(createBirthdayPrecision === 'exact' ||
                  createBirthdayPrecision === 'approximate') && (
                  <label>
                    <span>Date</span>
                    <input
                      type="date"
                      value={createBirthdayIso}
                      onChange={(e) => setCreateBirthdayIso(e.target.value)}
                    />
                  </label>
                )}

                {createBirthdayPrecision === 'year' && (
                  <label>
                    <span>Year</span>
                    <input
                      type="number"
                      min={1800}
                      max={2100}
                      value={createBirthdayYear}
                      onChange={(e) => setCreateBirthdayYear(e.target.value)}
                    />
                  </label>
                )}
              </div>

              <div className="people-form-actions">
                <button type="submit" className="btn btn-primary btn-sm">
                  Save profile
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowCreateForm(false)}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          <div className="people-toolbar">
            <div className="people-filter-tabs" role="tablist" aria-label="Filter people and pets">
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.id}
                  data-testid={`people-filter-${tab.id}`}
                  className={`people-filter-tab ${filter === tab.id ? 'is-active' : ''}`}
                  onClick={() => setFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="people-toolbar-right">
              <div className="people-search-box">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={searchQuery}
                  aria-label="Filter profiles by name"
                  placeholder="Filter by name…"
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <label className="people-checkbox-label">
                <input
                  type="checkbox"
                  checked={includeHidden}
                  onChange={(e) => setIncludeHidden(e.target.checked)}
                />
                <span>Show hidden</span>
              </label>
            </div>
          </div>

          {filter === 'unnamed' && counts.unnamed > 0 && (
            <p className="sub-text people-filter-hint" data-testid="people-filter-hint">
              We found someone you haven&apos;t named yet. Naming is optional — add a name whenever
              you&apos;d like.
            </p>
          )}

          {filter === 'needs_review' && (
            <p className="sub-text people-filter-hint" data-testid="people-filter-hint">
              We found photos that might belong to someone you know. Please check them.
            </p>
          )}

          {loading && (
            <div className="notice" role="status">
              Loading People &amp; Pets…
            </div>
          )}

          {!loading && identities.length === 0 && (
            <div className="notice" data-testid="people-empty-filter-notice">
              {counts.everyone === 0 ? (
                sourceCount === 0 ? (
                  <>
                    <span>
                      No photo folders connected yet. Add folders first, or create a new profile.
                    </span>
                    {onSelectFolders && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        style={{ marginLeft: '10px' }}
                        onClick={onSelectFolders}
                      >
                        Choose photo folders
                      </button>
                    )}
                  </>
                ) : (
                  (() => {
                    const actionLabel =
                      modelStatus?.state === 'ready' ? 'Look for people & pets' : 'Get started'
                    return `No people or pets grouped yet. Click "${actionLabel}" above or tag someone manually inside any photo.`
                  })()
                )
              ) : filter === 'unnamed' ? (
                'Everyone has a name right now. Naming is always optional.'
              ) : filter === 'needs_review' ? (
                'No uncertain matches need your review right now.'
              ) : (
                'No profiles match this filter right now.'
              )}
            </div>
          )}

          {identities.length > 0 && (
            <div className="people-cards-grid" data-testid="people-cards-grid">
              {[...identities]
                .sort((a, b) => Number(b.photoCount > 0) - Number(a.photoCount > 0))
                .map((identity) => (
                  <PeopleCard
                    key={identity.id}
                    identity={identity}
                    mergeMode={mergeMode}
                    isSelectedForMerge={mergeSelectedIds.includes(identity.id)}
                    onOpenOrToggleMerge={(id) => {
                      if (mergeMode) {
                        toggleMergeSelection(id)
                      } else {
                        void selectIdentity(id)
                      }
                    }}
                    onSubmitName={handleSubmitName}
                  />
                ))}
            </div>
          )}

          {renderAdvancedDetails()}
        </>
      )}

      {guidedQueue && (
        <GuidedNamingModal
          unnamedIdentities={guidedQueue}
          onSubmitName={handleSubmitName}
          onClose={() => setGuidedQueue(null)}
        />
      )}

      {renderDuplicateDialog()}

      {mergeReviewState && (
        <IdentityCorrectionModal
          sourceIdentity={mergeReviewState.source}
          allIdentities={identities}
          initialMergeMode={true}
          initialTargetId={mergeReviewState.targetId}
          onReclassify={reclassifyIdentity}
          onMerge={async (req) => {
            const res = await mergeIdentities(req)
            if (res?.success) {
              setMergeSelectedIds((prev) => prev.filter((id) => id !== req.sourceIdentityId))
              if (mergeSelectedIds.length <= 2) {
                setMergeMode(false)
                setMergeSelectedIds([])
              }
            }
            return res
          }}
          onClose={() => setMergeReviewState(null)}
        />
      )}
    </section>
  )
}
