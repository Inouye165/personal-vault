import { useEffect, useMemo, useState, type ReactElement } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  FolderOpen,
  Heart,
  HelpCircle,
  Merge,
  Pause,
  Play,
  Plus,
  Search,
  Sparkles,
  Scissors,
  Trash2,
  Undo2,
  User,
  Users,
  X
} from 'lucide-react'
import type { PhotoItem } from '../../../shared/validation/ipc-schemas'
import type {
  BirthdayPrecision,
  BirthdaySpec,
  IdentityDetailDto,
  IdentityFilter,
  IdentityKind,
  IdentityPhotoItemDto,
  IdentitySummaryDto,
  PeopleReviewQueueItem
} from '../../../shared/validation/people-ipc-schemas'
import { usePeoplePets } from '../hooks/usePeoplePets'
import { MediaViewerModal } from './MediaViewerModal'

export interface PeoplePetsPanelProps {
  readonly sourceCount: number
  readonly onSelectFolders?: () => void
}

const RELATIONSHIP_PRESETS = [
  'Daughter',
  'Son',
  'Grandchild',
  'Mother',
  'Father',
  'Sister',
  'Brother',
  'Spouse',
  'Friend',
  'Pet'
]

const SPECIES_PRESETS = ['dog', 'cat', 'rabbit', 'bird', 'horse', 'other']

function formatSpeciesLabel(kind: IdentityKind, species: string): string {
  if (kind === 'person') return 'Person'
  if (!species || species === 'animal') return 'Pet'
  return species.charAt(0).toUpperCase() + species.slice(1)
}

function getIdentityHeading(
  identity: Pick<IdentitySummaryDto, 'displayName' | 'isNamed' | 'kind' | 'species'>
): string {
  if (identity.isNamed && identity.displayName) return identity.displayName
  if (identity.kind === 'person') return 'Unnamed person'
  const sp =
    identity.species && identity.species !== 'animal' ? identity.species.toLowerCase() : 'pet'
  return `Unnamed ${sp}`
}

function formatBirthdaySummary(birthday: BirthdaySpec): string | null {
  if (birthday.precision === 'unknown') return null
  if (birthday.precision === 'year' && birthday.year) {
    return `Born ~${birthday.year}`
  }
  if (birthday.precision === 'approximate' && birthday.isoDate) {
    return `Born around ${birthday.isoDate}`
  }
  if (birthday.precision === 'exact' && birthday.isoDate) {
    return `Born ${birthday.isoDate}`
  }
  return null
}

function toViewerPhotoItem(photo: IdentityPhotoItemDto): PhotoItem {
  const dotIdx = photo.fileName.lastIndexOf('.')
  const extension = dotIdx >= 0 ? photo.fileName.slice(dotIdx).toLowerCase() : '.jpg'
  const parsedMs = photo.captureDate ? Date.parse(photo.captureDate) : Number.NaN
  return {
    id: photo.fileLocationId,
    sourceId: 1,
    originalPath: photo.originalPath,
    fileName: photo.fileName,
    extension,
    category: 'photo',
    mediaKind: 'photo',
    discoveryObservationId: 1,
    byteSize: photo.byteSize,
    filesystemBirthtimeMs: null,
    filesystemMtimeMs: photo.filesystemMtimeMs,
    inferredCaptureTimeMs: Number.isFinite(parsedMs) ? parsedMs : null,
    firstDiscoveredAtMs: photo.filesystemMtimeMs ?? 0,
    lastSeenAtMs: photo.filesystemMtimeMs ?? 0,
    activeHash: photo.sha256,
    activeHashVerifiedAtMs: null,
    rating: null,
    flag: 'none',
    annotationVersion: 0
  }
}

function PortraitCropImage({
  fileLocationId,
  bbox,
  alt,
  fallbackLabel,
  kind,
  sizePx = 180
}: {
  readonly fileLocationId: number | null
  readonly bbox: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  } | null
  readonly alt: string
  readonly fallbackLabel: string
  readonly kind: IdentityKind
  readonly sizePx?: number
}): ReactElement {
  const [loaded, setLoaded] = useState<{
    readonly key: string
    readonly url: string | null
  } | null>(null)
  const key =
    fileLocationId && bbox
      ? `${fileLocationId}:${bbox.x.toFixed(4)}:${bbox.y.toFixed(4)}:${bbox.w.toFixed(4)}:${bbox.h.toFixed(4)}:${sizePx}`
      : ''

  useEffect(() => {
    let cancelled = false
    if (!fileLocationId || !bbox || !window.api?.getIdentityPortrait) {
      return
    }
    void window.api
      .getIdentityPortrait({ fileLocationId, bbox, sizePx })
      .then((res) => {
        if (cancelled) return
        setLoaded({ key, url: res.status === 'ok' ? res.dataUrl : null })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key, url: null })
      })
    return () => {
      cancelled = true
    }
  }, [key, fileLocationId, bbox, sizePx])

  const dataUrl = loaded?.key === key ? loaded.url : null

  if (dataUrl) {
    return <img src={dataUrl} alt={alt} className="people-portrait-img" draggable={false} />
  }
  const initial = fallbackLabel.trim().charAt(0).toUpperCase() || '?'
  return (
    <div className="people-portrait-fallback" aria-hidden="true">
      {kind === 'pet' ? (
        <Heart size={24} />
      ) : fallbackLabel ? (
        <span>{initial}</span>
      ) : (
        <User size={24} />
      )}
    </div>
  )
}

function PhotoThumbnailImg({
  photo,
  alt
}: {
  readonly photo: Pick<IdentityPhotoItemDto, 'fileLocationId' | 'byteSize' | 'filesystemMtimeMs'>
  readonly alt: string
}): ReactElement {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!window.api?.getThumbnail) return
    void window.api
      .getThumbnail({
        locationId: photo.fileLocationId,
        expectedByteSize: photo.byteSize,
        expectedMtimeMs: photo.filesystemMtimeMs
      })
      .then((res) => {
        if (!cancelled && res.status === 'ready') {
          setSrc(res.dataUrl)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [photo.fileLocationId, photo.byteSize, photo.filesystemMtimeMs])

  if (src) {
    return (
      <img src={src} alt={alt} className="people-photo-thumb" loading="lazy" draggable={false} />
    )
  }
  return <div className="people-photo-thumb-placeholder" aria-hidden="true" />
}

export function PeoplePetsPanel({
  sourceCount,
  onSelectFolders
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
  } = usePeoplePets()

  const [enteredWorkspace, setEnteredWorkspace] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)

  // Add new profile modal/inline state
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [createKind, setCreateKind] = useState<IdentityKind>('person')
  const [createSpecies, setCreateSpecies] = useState('dog')
  const [createName, setCreateName] = useState('')
  const [createBirthdayPrecision, setCreateBirthdayPrecision] =
    useState<BirthdayPrecision>('unknown')
  const [createBirthdayIso, setCreateBirthdayIso] = useState('')
  const [createBirthdayYear, setCreateBirthdayYear] = useState('')

  // Selection for Merge / Split
  const [mergeMode, setMergeMode] = useState(false)
  const [mergeSelectedIds, setMergeSelectedIds] = useState<readonly string[]>([])

  // Profile editor fields in detail view
  const [editName, setEditName] = useState('')
  const [editKind, setEditKind] = useState<IdentityKind>('person')
  const [editSpecies, setEditSpecies] = useState('human')
  const [editAliasesText, setEditAliasesText] = useState('')
  const [editBirthdayPrecision, setEditBirthdayPrecision] = useState<BirthdayPrecision>('unknown')
  const [editBirthdayIso, setEditBirthdayIso] = useState('')
  const [editBirthdayYear, setEditBirthdayYear] = useState('')
  const [editDeathDate, setEditDeathDate] = useState('')
  const [showProfileEditor, setShowProfileEditor] = useState(false)

  // Add relationship fields
  const [relLabel, setRelLabel] = useState('Daughter')
  const [relCustomLabel, setRelCustomLabel] = useState('')
  const [relTargetId, setRelTargetId] = useState('')

  // Split & Delete controls
  const [splitMode, setSplitMode] = useState(false)
  const [splitObsIds, setSplitObsIds] = useState<readonly string[]>([])
  const [splitNewName, setSplitNewName] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [mergeIntoId, setMergeIntoId] = useState('')

  // Reassign picker inside Review item
  const [reassignObsId, setReassignObsId] = useState<string | null>(null)
  const [reassignTargetId, setReassignTargetId] = useState<string>('')

  // User photo date annotation editor
  const [dateEditFileId, setDateEditFileId] = useState<number | null>(null)
  const [datePrecision, setDatePrecision] = useState<
    'exact' | 'month' | 'year' | 'unreliable_exif'
  >('exact')
  const [dateFromInput, setDateFromInput] = useState('')
  const [dateLabelInput, setDateLabelInput] = useState('')

  // Viewer modal state
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)

  const openIdentityWorkspace = async (identityId: string | null): Promise<void> => {
    setShowProfileEditor(false)
    setSplitMode(false)
    setSplitObsIds([])
    setConfirmDelete(false)
    setMergeIntoId('')
    setDateEditFileId(null)
    await selectIdentity(identityId)
  }

  const allSelectedPhotos = useMemo(
    () => [...datedPhotos, ...unknownDatePhotos],
    [datedPhotos, unknownDatePhotos]
  )
  const viewerItems = useMemo(() => allSelectedPhotos.map(toViewerPhotoItem), [allSelectedPhotos])

  const otherIdentities = useMemo(
    () => identities.filter((item) => item.id !== selectedIdentity?.id),
    [identities, selectedIdentity?.id]
  )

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

  const isIntroMode =
    !enteredWorkspace &&
    !selectedIdentity &&
    identities.length === 0 &&
    !showCreateForm &&
    (!recognitionProgress ||
      (recognitionProgress.status === 'idle' &&
        recognitionProgress.coverageAnalyzed === 0 &&
        recognitionProgress.totalPhotos === 0))

  const handleCreateSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const birthday: BirthdaySpec =
      createBirthdayPrecision === 'exact' || createBirthdayPrecision === 'approximate'
        ? {
            precision: createBirthdayPrecision,
            isoDate: createBirthdayIso.trim() || null
          }
        : createBirthdayPrecision === 'year'
          ? {
              precision: 'year',
              year: createBirthdayYear.trim() ? Number.parseInt(createBirthdayYear, 10) : null
            }
          : { precision: 'unknown' }

    const res = await createIdentity({
      kind: createKind,
      species: createKind === 'person' ? 'human' : createSpecies.trim() || 'pet',
      displayName: createName.trim() || null,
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
  }

  const handleSaveProfileEdit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!selectedIdentity) return
    const aliases = editAliasesText
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    const birthday: BirthdaySpec =
      editBirthdayPrecision === 'exact' || editBirthdayPrecision === 'approximate'
        ? {
            precision: editBirthdayPrecision,
            isoDate: editBirthdayIso.trim() || null
          }
        : editBirthdayPrecision === 'year'
          ? {
              precision: 'year',
              year: editBirthdayYear.trim() ? Number.parseInt(editBirthdayYear, 10) : null
            }
          : { precision: 'unknown' }

    const res = await updateIdentity({
      identityId: selectedIdentity.id,
      kind: editKind,
      species: editKind === 'person' ? 'human' : editSpecies.trim() || 'pet',
      displayName: editName.trim() || null,
      aliases,
      birthday,
      deathDateIso: editDeathDate.trim() || null
    })
    if (res?.success) {
      setShowProfileEditor(false)
    }
  }

  const handleAddRelationship = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!selectedIdentity) return
    const labelToUse = (relLabel === '__custom__' ? relCustomLabel : relLabel).trim()
    if (!labelToUse) return
    await addRelationship({
      identityId: selectedIdentity.id,
      label: labelToUse,
      relatedToIdentityId: relTargetId || null
    })
    setRelCustomLabel('')
    setRelTargetId('')
  }

  const handleReviewAction = async (
    item: PeopleReviewQueueItem,
    action: 'confirm' | 'reject' | 'unsure',
    identityId?: string | null
  ): Promise<void> => {
    await assignObservation({
      observationId: item.observation.id,
      action,
      identityId:
        identityId !== undefined
          ? identityId
          : (selectedIdentity?.id ?? item.observation.suggestedIdentityId ?? null)
    })
  }

  const handleSavePhotoDate = async (fileLocationId: number): Promise<void> => {
    const cleanFrom = dateFromInput.trim()
    const isUnreliable = datePrecision === 'unreliable_exif'
    await setPhotoUserDate({
      fileLocationId,
      datePrecision,
      dateFrom: !isUnreliable && /^\d{4}-\d{2}-\d{2}$/.test(cleanFrom) ? cleanFrom : null,
      displayLabel:
        dateLabelInput.trim() ||
        (!isUnreliable && cleanFrom
          ? datePrecision === 'exact'
            ? cleanFrom
            : `Around ${cleanFrom}`
          : null)
    })
    setDateEditFileId(null)
    setDateFromInput('')
    setDateLabelInput('')
  }

  const toggleMergeSelection = (id: string): void => {
    setMergeSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    )
  }

  const handleConfirmMergeSelected = async (): Promise<void> => {
    if (mergeSelectedIds.length < 2) return
    const targetId = mergeSelectedIds[0]
    if (!targetId) return
    for (const sourceId of mergeSelectedIds.slice(1)) {
      await mergeIdentities({ sourceIdentityId: sourceId, targetIdentityId: targetId })
    }
    setMergeSelectedIds([])
    setMergeMode(false)
  }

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

        {isCompleted && prog && (prog.unsupportedPhotos > 0 || prog.failedPhotos > 0) && (
          <div className="people-banner-row">
            <div>
              <strong>Finished checking photos</strong>
              <p className="sub-text">
                Analyzed {prog.analyzedPhotos.toLocaleString()} photos.
                {prog.unsupportedPhotos > 0
                  ? ` ${prog.unsupportedPhotos} file(s) used a format that cannot be analyzed automatically (you can still tag them by hand).`
                  : ''}
                {prog.failedPhotos > 0
                  ? ` ${prog.failedPhotos} file(s) could not be opened or appear damaged.`
                  : ''}
              </p>
            </div>
          </div>
        )}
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

  const renderDetailView = (detail: IdentityDetailDto): ReactElement => {
    const nameLabel = getIdentityHeading(detail)
    const birthdaySummary = formatBirthdaySummary(detail.birthday)
    const unconfirmedMatches = datedPhotos
      .concat(unknownDatePhotos)
      .filter((p) => p.assignmentState === 'needs_review')

    return (
      <div className="people-detail-view" data-testid="people-detail-view">
        <div className="people-detail-topbar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="people-back-btn"
            onClick={() => void selectIdentity(null)}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>Back to People &amp; Pets</span>
          </button>

          <div className="people-detail-topbar-actions">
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
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="people-edit-profile-btn"
              onClick={() => {
                if (!showProfileEditor) {
                  setEditName(detail.displayName ?? '')
                  setEditKind(detail.kind)
                  setEditSpecies(detail.species)
                  setEditAliasesText(detail.aliases.map((a) => a.alias).join(', '))
                  setEditBirthdayPrecision(detail.birthday.precision)
                  setEditBirthdayIso(detail.birthday.isoDate ?? '')
                  setEditBirthdayYear(detail.birthday.year ? String(detail.birthday.year) : '')
                  setEditDeathDate(detail.deathDateIso ?? '')
                }
                setShowProfileEditor((v) => !v)
              }}
            >
              <span>{showProfileEditor ? 'Close profile editor' : 'Edit profile'}</span>
            </button>
          </div>
        </div>

        <section className="people-detail-header-card">
          <div className="people-detail-portrait-wrap">
            <PortraitCropImage
              fileLocationId={detail.preferredFileLocationId}
              bbox={detail.preferredBbox}
              alt={nameLabel}
              fallbackLabel={nameLabel}
              kind={detail.kind}
              sizePx={220}
            />
          </div>

          <div className="people-detail-summary">
            <div className="people-detail-title-row">
              <h2 data-testid="people-detail-name">{nameLabel}</h2>
              <span className="people-kind-pill">
                {formatSpeciesLabel(detail.kind, detail.species)}
              </span>
              {!detail.recognitionEnabled && (
                <span className="people-muted-pill">Recognition paused</span>
              )}
              {detail.isHidden && <span className="people-muted-pill">Hidden</span>}
            </div>

            <p className="sub-text">
              {detail.photoCount} {detail.photoCount === 1 ? 'photo' : 'photos'}
              {detail.confirmedCount > 0 ? ` (${detail.confirmedCount} confirmed)` : ''}
              {birthdaySummary ? ` · ${birthdaySummary}` : ''}
              {detail.deathDateIso ? ` · Passed ${detail.deathDateIso}` : ''}
            </p>

            {detail.aliases.length > 0 && (
              <p className="sub-text">
                Also called: {detail.aliases.map((a) => a.alias).join(', ')}
              </p>
            )}

            {detail.relationships.length > 0 && (
              <div className="people-relationship-chips">
                {detail.relationships.map((rel) => (
                  <span key={rel.id} className="people-rel-chip">
                    {rel.label}
                    {rel.relatedToName ? `: ${rel.relatedToName}` : ''}
                    <button
                      type="button"
                      className="people-chip-remove"
                      aria-label={`Remove ${rel.label} relationship`}
                      onClick={() => void removeRelationship(rel.id)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="people-quick-controls">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  void updateIdentity({
                    identityId: detail.id,
                    isHidden: !detail.isHidden
                  })
                }
              >
                {detail.isHidden ? (
                  <Eye size={14} aria-hidden="true" />
                ) : (
                  <EyeOff size={14} aria-hidden="true" />
                )}
                <span>{detail.isHidden ? 'Show in gallery' : 'Hide from gallery'}</span>
              </button>

              {!detail.isNamed && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    void updateIdentity({
                      identityId: detail.id,
                      isIgnoredUnknown: !detail.isIgnoredUnknown
                    })
                  }
                >
                  <span>
                    {detail.isIgnoredUnknown ? 'Stop ignoring unknown' : 'Ignore unknown group'}
                  </span>
                </button>
              )}

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  void updateIdentity({
                    identityId: detail.id,
                    recognitionEnabled: !detail.recognitionEnabled
                  })
                }
              >
                <span>
                  {detail.recognitionEnabled
                    ? 'Pause matching for this profile'
                    : 'Resume matching'}
                </span>
              </button>

              {otherIdentities.length > 0 && (
                <div className="people-inline-merge">
                  <select
                    aria-label="Merge into another profile"
                    value={mergeIntoId}
                    onChange={(e) => setMergeIntoId(e.target.value)}
                  >
                    <option value="">Merge into…</option>
                    {otherIdentities.map((other) => (
                      <option key={other.id} value={other.id}>
                        {getIdentityHeading(other)} ({other.photoCount})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={!mergeIntoId}
                    onClick={() => {
                      if (mergeIntoId) {
                        void mergeIdentities({
                          sourceIdentityId: detail.id,
                          targetIdentityId: mergeIntoId
                        })
                      }
                    }}
                  >
                    <Merge size={14} aria-hidden="true" />
                    <span>Merge</span>
                  </button>
                </div>
              )}

              {!confirmDelete ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="people-delete-btn"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>Delete profile</span>
                </button>
              ) : (
                <div className="people-delete-confirm" role="alert">
                  <span>
                    Remove &ldquo;{nameLabel}&rdquo; and its recognition groupings? Your original
                    photos are never deleted.
                  </span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    data-testid="people-confirm-delete-btn"
                    onClick={() => void deleteIdentity(detail.id)}
                  >
                    Yes, remove profile
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setConfirmDelete(false)}
                  >
                    Keep
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>

        {showProfileEditor && (
          <form
            className="people-editor-card"
            data-testid="people-profile-editor"
            onSubmit={(e) => void handleSaveProfileEdit(e)}
          >
            <h3>Edit profile details</h3>
            <div className="people-form-grid">
              <label>
                <span>Name or nickname</span>
                <input
                  type="text"
                  value={editName}
                  placeholder="Enter a name (e.g., Dobby, Alexandria)"
                  onChange={(e) => setEditName(e.target.value)}
                />
              </label>

              <label>
                <span>Also known as (comma separated)</span>
                <input
                  type="text"
                  value={editAliasesText}
                  placeholder="e.g., Dobbs, Little Pup"
                  onChange={(e) => setEditAliasesText(e.target.value)}
                />
              </label>

              <label>
                <span>Type</span>
                <select
                  value={editKind}
                  onChange={(e) => setEditKind(e.target.value as IdentityKind)}
                >
                  <option value="person">Person</option>
                  <option value="pet">Pet / Animal</option>
                </select>
              </label>

              {editKind === 'pet' && (
                <label>
                  <span>Animal</span>
                  <input
                    type="text"
                    list="people-species-list"
                    value={editSpecies}
                    onChange={(e) => setEditSpecies(e.target.value)}
                    placeholder="dog, cat, rabbit…"
                  />
                  <datalist id="people-species-list">
                    {SPECIES_PRESETS.map((sp) => (
                      <option key={sp} value={sp} />
                    ))}
                  </datalist>
                </label>
              )}

              <label>
                <span>Birthday</span>
                <select
                  value={editBirthdayPrecision}
                  onChange={(e) => setEditBirthdayPrecision(e.target.value as BirthdayPrecision)}
                >
                  <option value="unknown">Unknown</option>
                  <option value="exact">Exact date</option>
                  <option value="approximate">Approximate date</option>
                  <option value="year">Birth year only</option>
                </select>
              </label>

              {(editBirthdayPrecision === 'exact' || editBirthdayPrecision === 'approximate') && (
                <label>
                  <span>{editBirthdayPrecision === 'exact' ? 'Birth date' : 'Around date'}</span>
                  <input
                    type="date"
                    value={editBirthdayIso}
                    onChange={(e) => setEditBirthdayIso(e.target.value)}
                  />
                </label>
              )}

              {editBirthdayPrecision === 'year' && (
                <label>
                  <span>Birth year</span>
                  <input
                    type="number"
                    min={1800}
                    max={2100}
                    value={editBirthdayYear}
                    placeholder="e.g., 2020"
                    onChange={(e) => setEditBirthdayYear(e.target.value)}
                  />
                </label>
              )}

              <label>
                <span>Optional passed-away date</span>
                <input
                  type="date"
                  value={editDeathDate}
                  onChange={(e) => setEditDeathDate(e.target.value)}
                />
              </label>
            </div>

            <div className="people-form-actions">
              <button type="submit" className="btn btn-primary btn-sm">
                Save details
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowProfileEditor(false)}
              >
                Cancel
              </button>
            </div>

            <div className="people-rel-editor-divider" />
            <h4>Add family or pet relationship</h4>
            <div className="people-rel-add-row">
              <select value={relLabel} onChange={(e) => setRelLabel(e.target.value)}>
                {RELATIONSHIP_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {preset}
                  </option>
                ))}
                <option value="__custom__">Custom label…</option>
              </select>
              {relLabel === '__custom__' && (
                <input
                  type="text"
                  value={relCustomLabel}
                  placeholder="Enter relationship label"
                  onChange={(e) => setRelCustomLabel(e.target.value)}
                />
              )}
              <select value={relTargetId} onChange={(e) => setRelTargetId(e.target.value)}>
                <option value="">(Optional) Link to another profile…</option>
                {otherIdentities.map((other) => (
                  <option key={other.id} value={other.id}>
                    {getIdentityHeading(other)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={(e) => void handleAddRelationship(e)}
              >
                Add relationship
              </button>
            </div>
          </form>
        )}

        {reviewItems.length > 0 && (
          <section className="people-review-section" data-testid="people-review-section">
            <div className="people-section-header">
              <div>
                <h3>Needs your confirmation ({reviewItems.length})</h3>
                <p className="sub-text">
                  Review possible matches so Personal Vault learns accurately without guessing.
                </p>
              </div>
              {reviewItems.length > 1 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="people-bulk-confirm-btn"
                  onClick={() =>
                    void bulkConfirmObservations(
                      reviewItems.map((r) => r.observation.id),
                      detail.id
                    )
                  }
                >
                  <Check size={14} aria-hidden="true" />
                  <span>Confirm all {reviewItems.length}</span>
                </button>
              )}
            </div>

            <div className="people-review-grid">
              {reviewItems.map((item) => {
                const rejectLabel =
                  detail.kind === 'pet'
                    ? `This isn't ${detail.displayName || 'this pet'}`
                    : 'This is someone else'
                const chooseLabel =
                  detail.kind === 'pet' ? 'Choose another pet' : 'Choose another person'

                return (
                  <article key={item.observation.id} className="people-review-card">
                    <div className="people-review-thumb-wrap">
                      <PortraitCropImage
                        fileLocationId={item.observation.fileLocationId}
                        bbox={item.observation.bbox}
                        alt={item.fileName}
                        fallbackLabel={nameLabel}
                        kind={detail.kind}
                        sizePx={160}
                      />
                    </div>
                    <div className="people-review-meta">
                      <strong title={item.fileName}>{item.fileName}</strong>
                      <span className="sub-text">
                        {item.captureDateDisplay ?? 'Date unknown'}
                        {item.observation.suggestionReason
                          ? ` · ${item.observation.suggestionReason}`
                          : ''}
                      </span>
                    </div>
                    <div className="people-review-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleReviewAction(item, 'confirm', detail.id)}
                      >
                        Yes, this is {detail.displayName || 'them'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleReviewAction(item, 'reject', detail.id)}
                      >
                        {rejectLabel}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setReassignObsId(
                            reassignObsId === item.observation.id ? null : item.observation.id
                          )
                          setReassignTargetId('')
                        }}
                      >
                        {chooseLabel}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleReviewAction(item, 'unsure', null)}
                      >
                        <HelpCircle size={13} aria-hidden="true" />
                        <span>I&apos;m not sure</span>
                      </button>
                    </div>
                    {reassignObsId === item.observation.id && (
                      <div className="people-reassign-picker">
                        <select
                          aria-label={chooseLabel}
                          value={reassignTargetId}
                          onChange={(e) => setReassignTargetId(e.target.value)}
                        >
                          <option value="">Select profile…</option>
                          {otherIdentities.map((other) => (
                            <option key={other.id} value={other.id}>
                              {getIdentityHeading(other)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={!reassignTargetId}
                          onClick={() => {
                            if (reassignTargetId) {
                              void assignObservation({
                                observationId: item.observation.id,
                                action: 'reassign',
                                identityId: reassignTargetId
                              })
                              setReassignObsId(null)
                            }
                          }}
                        >
                          Assign
                        </button>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          </section>
        )}

        <section className="people-gallery-controls">
          <div className="people-gallery-filter-group">
            <label className="people-inline-label">
              <span>Order:</span>
              <select
                data-testid="people-sort-select"
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value as 'oldest_first' | 'newest_first')}
              >
                <option value="oldest_first">Oldest to newest</option>
                <option value="newest_first">Newest to oldest</option>
              </select>
            </label>

            <label className="people-checkbox-label">
              <input
                type="checkbox"
                checked={confirmedOnly}
                data-testid="people-confirmed-only-toggle"
                onChange={(e) => setConfirmedOnly(e.target.checked)}
              />
              <span>Confirmed photos only</span>
            </label>

            {unconfirmedMatches.length > 0 && reviewItems.length === 0 && (
              <span className="sub-text">{unconfirmedMatches.length} waiting for review</span>
            )}
          </div>

          <div className="people-gallery-split-controls">
            <button
              type="button"
              className={`btn btn-sm ${splitMode ? 'btn-primary' : 'btn-secondary'}`}
              data-testid="people-split-toggle-btn"
              onClick={() => {
                setSplitMode((v) => !v)
                setSplitObsIds([])
              }}
            >
              <Scissors size={14} aria-hidden="true" />
              <span>{splitMode ? 'Done selecting' : 'Separate wrong photos'}</span>
            </button>

            {splitMode && splitObsIds.length > 0 && (
              <div className="people-split-confirm-bar">
                <input
                  type="text"
                  placeholder="Optional name for new profile"
                  value={splitNewName}
                  onChange={(e) => setSplitNewName(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="people-split-submit-btn"
                  onClick={() => {
                    void splitObservations({
                      observationIds: [...splitObsIds],
                      kind: detail.kind,
                      species: detail.species,
                      displayName: splitNewName.trim() || null
                    }).then((res) => {
                      if (res?.success) {
                        setSplitMode(false)
                        setSplitObsIds([])
                        setSplitNewName('')
                      }
                    })
                  }}
                >
                  Move {splitObsIds.length} to new profile
                </button>
              </div>
            )}
          </div>
        </section>

        {photosLoading && (
          <div className="notice" role="status">
            Loading photos…
          </div>
        )}

        {!photosLoading && allSelectedPhotos.length === 0 && (
          <div className="notice">
            No photos matched right now. Open any photo in Photos and click &ldquo;Tag person or
            pet&rdquo; to add one manually.
          </div>
        )}

        {datedPhotos.length > 0 && (
          <section className="people-photo-section" data-testid="people-dated-photos-section">
            <h3>Dated photos ({totalDatedCount})</h3>
            <div className="people-photo-grid">
              {datedPhotos.map((photo) => {
                const viewerPos = allSelectedPhotos.findIndex(
                  (item) => item.observationId === photo.observationId
                )
                const isSelectedForSplit = splitObsIds.includes(photo.observationId)

                return (
                  <article key={photo.observationId} className="people-photo-card">
                    <button
                      type="button"
                      className="people-photo-open-btn"
                      onClick={() => {
                        if (splitMode) {
                          setSplitObsIds((prev) =>
                            prev.includes(photo.observationId)
                              ? prev.filter((id) => id !== photo.observationId)
                              : [...prev, photo.observationId]
                          )
                        } else if (viewerPos >= 0) {
                          setViewerIndex(viewerPos)
                        }
                      }}
                    >
                      <PhotoThumbnailImg photo={photo} alt={photo.fileName} />
                    </button>
                    <div className="people-photo-card-footer">
                      <span className="people-photo-date">
                        {photo.captureDateDisplay ?? photo.captureDate ?? 'Dated'}
                        {photo.dateSource === 'user' ? ' (Entered)' : ''}
                      </span>
                      <span className={`people-state-dot people-state-${photo.assignmentState}`}>
                        {photo.assignmentState === 'confirmed'
                          ? 'Confirmed'
                          : photo.assignmentState === 'auto_matched'
                            ? 'Matched'
                            : 'Needs review'}
                      </span>
                    </div>
                    <div className="people-photo-card-actions">
                      {splitMode ? (
                        <label className="people-checkbox-label">
                          <input
                            type="checkbox"
                            checked={isSelectedForSplit}
                            onChange={() =>
                              setSplitObsIds((prev) =>
                                prev.includes(photo.observationId)
                                  ? prev.filter((id) => id !== photo.observationId)
                                  : [...prev, photo.observationId]
                              )
                            }
                          />
                          <span>Move out</span>
                        </label>
                      ) : (
                        <>
                          {detail.preferredObservationId !== photo.observationId && (
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() =>
                                void updateIdentity({
                                  identityId: detail.id,
                                  preferredObservationId: photo.observationId
                                })
                              }
                            >
                              Set portrait
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-link"
                            onClick={() => {
                              setDateEditFileId(
                                dateEditFileId === photo.fileLocationId
                                  ? null
                                  : photo.fileLocationId
                              )
                              setDateFromInput(photo.captureDate?.slice(0, 10) ?? '')
                            }}
                          >
                            Fix date
                          </button>
                          <button
                            type="button"
                            className="btn-link"
                            onClick={() =>
                              void assignObservation({
                                observationId: photo.observationId,
                                action: 'reject',
                                identityId: detail.id
                              })
                            }
                          >
                            Remove
                          </button>
                        </>
                      )}
                    </div>

                    {dateEditFileId === photo.fileLocationId && (
                      <div className="people-date-popover">
                        <p className="sub-text">
                          Save a date note for this photo without modifying the original file.
                        </p>
                        <select
                          aria-label="Date accuracy"
                          value={datePrecision}
                          onChange={(e) => {
                            const nextPrec = e.target.value as
                              'exact' | 'month' | 'year' | 'unreliable_exif'
                            setDatePrecision(nextPrec)
                            if (nextPrec === 'unreliable_exif') {
                              setDateFromInput('')
                            }
                          }}
                        >
                          <option value="exact">Exact date</option>
                          <option value="month">Approximate month</option>
                          <option value="year">Approximate year</option>
                          <option value="unreliable_exif">Camera date is wrong</option>
                        </select>
                        {datePrecision !== 'unreliable_exif' && (
                          <input
                            type="date"
                            aria-label="Corrected photo date"
                            value={dateFromInput}
                            onChange={(e) => setDateFromInput(e.target.value)}
                          />
                        )}
                        <input
                          type="text"
                          aria-label="Optional date note"
                          placeholder="Optional note (e.g., Summer 2021)"
                          value={dateLabelInput}
                          onChange={(e) => setDateLabelInput(e.target.value)}
                        />
                        <div className="people-form-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void handleSavePhotoDate(photo.fileLocationId)}
                          >
                            Save date
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setDateEditFileId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          </section>
        )}

        {unknownDatePhotos.length > 0 && (
          <section
            className="people-photo-section people-unknown-dates-section"
            data-testid="people-unknown-date-photos-section"
          >
            <h3>Date unknown ({totalUnknownDateCount})</h3>
            <p className="sub-text">
              These photos do not have a reliable capture date. Original file timestamps are kept
              separate and never treated as when the photo was taken.
            </p>
            <div className="people-photo-grid">
              {unknownDatePhotos.map((photo) => {
                const viewerPos = allSelectedPhotos.findIndex(
                  (item) => item.observationId === photo.observationId
                )
                return (
                  <article key={photo.observationId} className="people-photo-card">
                    <button
                      type="button"
                      className="people-photo-open-btn"
                      onClick={() => {
                        if (viewerPos >= 0) setViewerIndex(viewerPos)
                      }}
                    >
                      <PhotoThumbnailImg photo={photo} alt={photo.fileName} />
                    </button>
                    <div className="people-photo-card-footer">
                      <span className="people-photo-date">Date unknown</span>
                    </div>
                    <div className="people-photo-card-actions">
                      <button
                        type="button"
                        className="btn-link"
                        onClick={() => {
                          setDateEditFileId(
                            dateEditFileId === photo.fileLocationId ? null : photo.fileLocationId
                          )
                          setDatePrecision('exact')
                          setDateFromInput('')
                        }}
                      >
                        <Calendar size={12} aria-hidden="true" />
                        <span>Add date</span>
                      </button>
                      <button
                        type="button"
                        className="btn-link"
                        onClick={() =>
                          void assignObservation({
                            observationId: photo.observationId,
                            action: 'reject',
                            identityId: detail.id
                          })
                        }
                      >
                        Remove
                      </button>
                    </div>
                    {dateEditFileId === photo.fileLocationId && (
                      <div className="people-date-popover">
                        <p className="sub-text">
                          Save a date note for this photo without touching the original file.
                        </p>
                        <select
                          value={datePrecision}
                          onChange={(e) =>
                            setDatePrecision(
                              e.target.value as 'exact' | 'month' | 'year' | 'unreliable_exif'
                            )
                          }
                        >
                          <option value="exact">Exact date</option>
                          <option value="month">Approximate month</option>
                          <option value="year">Approximate year</option>
                        </select>
                        <input
                          type="date"
                          value={dateFromInput}
                          onChange={(e) => setDateFromInput(e.target.value)}
                        />
                        <input
                          type="text"
                          placeholder="Optional note (e.g., Around Christmas 2019)"
                          value={dateLabelInput}
                          onChange={(e) => setDateLabelInput(e.target.value)}
                        />
                        <div className="people-form-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void handleSavePhotoDate(photo.fileLocationId)}
                          >
                            Save date
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setDateEditFileId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          </section>
        )}

        <MediaViewerModal
          open={viewerIndex !== null}
          items={viewerItems}
          getItemAtIndex={(idx) => viewerItems[idx]}
          totalCount={viewerItems.length}
          currentIndex={viewerIndex}
          onNavigate={(idx) => setViewerIndex(idx)}
          onClose={() => {
            setViewerIndex(null)
            void refreshAll()
          }}
          onOpenDetails={() => setViewerIndex(null)}
          onPeopleUpdated={() => void refreshAll()}
        />
      </div>
    )
  }

  if (selectedIdentity) {
    return (
      <section className="people-panel" aria-label="People and Pets">
        {error && (
          <div className="notice notice-error" role="alert">
            <span>{error}</span>
            <button type="button" className="btn-link" onClick={clearError}>
              Dismiss
            </button>
          </div>
        )}
        {notice && (
          <div className="notice" role="status">
            <span>{notice}</span>
            <button type="button" className="btn-link" onClick={clearNotice}>
              Dismiss
            </button>
          </div>
        )}
        {renderProgressAndSetupBanner()}
        {renderDetailView(selectedIdentity)}
      </section>
    )
  }

  return (
    <section className="people-panel" aria-label="People and Pets">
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
        <div className="notice" role="status">
          <span>{notice}</span>
          <button type="button" className="btn-link" onClick={clearNotice}>
            Dismiss
          </button>
        </div>
      )}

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
              <button
                type="button"
                className="btn btn-primary"
                data-testid="people-get-started-btn"
                onClick={() => void handleGetStarted()}
              >
                Get started
              </button>
              {sourceCount === 0 && onSelectFolders && (
                <button type="button" className="btn btn-secondary" onClick={onSelectFolders}>
                  Choose photo folders
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="people-manual-create-intro-btn"
                onClick={() => {
                  setEnteredWorkspace(true)
                  setShowCreateForm(true)
                }}
              >
                Create profile manually
              </button>
            </div>

            {renderAdvancedDetails()}
          </div>
        </div>
      ) : (
        <>
          <header className="people-header">
            <div className="people-header-title">
              <h2>People &amp; Pets</h2>
              <p className="sub-text">
                Everything stays private on your computer. Confirm or correct names anytime.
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

              {identities.length >= 2 && (
                <button
                  type="button"
                  className={`btn btn-sm ${mergeMode ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => {
                    setMergeMode((v) => !v)
                    setMergeSelectedIds([])
                  }}
                >
                  <Merge size={14} aria-hidden="true" />
                  <span>{mergeMode ? 'Cancel merge' : 'Merge groups'}</span>
                </button>
              )}

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="people-add-profile-btn"
                onClick={() => setShowCreateForm((v) => !v)}
              >
                <Plus size={14} aria-hidden="true" />
                <span>Add person or pet</span>
              </button>

              {sourceCount > 0 && recognitionProgress?.status !== 'running' && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="people-scan-photos-btn"
                  onClick={() => void handleGetStarted()}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>
                    {modelStatus?.state === 'ready' ? 'Look for people & pets' : 'Get started'}
                  </span>
                </button>
              )}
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
              <h3>Add a person or pet</h3>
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
              {(
                [
                  { id: 'everyone', label: `Everyone (${counts.everyone})` },
                  { id: 'people', label: `People (${counts.people})` },
                  { id: 'pets', label: `Pets (${counts.pets})` },
                  { id: 'unnamed', label: `Unnamed (${counts.unnamed})` },
                  { id: 'needs_review', label: `Needs review (${counts.needsReview})` }
                ] as readonly { readonly id: IdentityFilter; readonly label: string }[]
              ).map((tab) => (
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
                      No photo folders connected yet. Add folders first, or create a profile
                      manually.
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
                  'No people or pets grouped yet. Click "Look for people & pets" above or tag someone manually inside any photo.'
                )
              ) : (
                'No profiles match this filter right now.'
              )}
            </div>
          )}

          {identities.length > 0 && (
            <div className="people-cards-grid" data-testid="people-cards-grid">
              {identities.map((identity) => {
                const heading = getIdentityHeading(identity)
                const bday = formatBirthdaySummary(identity.birthday)
                const isSelectedForMerge = mergeSelectedIds.includes(identity.id)

                return (
                  <article
                    key={identity.id}
                    className={`people-card ${isSelectedForMerge ? 'is-merge-selected' : ''}`}
                    data-testid={`people-card-${identity.id}`}
                  >
                    <button
                      type="button"
                      className="people-card-btn"
                      onClick={() => {
                        if (mergeMode) {
                          toggleMergeSelection(identity.id)
                        } else {
                          void openIdentityWorkspace(identity.id)
                        }
                      }}
                    >
                      <div className="people-card-portrait">
                        <PortraitCropImage
                          fileLocationId={identity.preferredFileLocationId}
                          bbox={identity.preferredBbox}
                          alt={heading}
                          fallbackLabel={heading}
                          kind={identity.kind}
                          sizePx={180}
                        />
                        {identity.needsReviewCount > 0 && (
                          <span className="people-card-review-badge">
                            {identity.needsReviewCount} to review
                          </span>
                        )}
                      </div>
                      <div className="people-card-body">
                        <strong className="people-card-name" title={heading}>
                          {heading}
                        </strong>
                        <span className="people-card-meta">
                          {formatSpeciesLabel(identity.kind, identity.species)} ·{' '}
                          {identity.photoCount} {identity.photoCount === 1 ? 'photo' : 'photos'}
                        </span>
                        {bday && <span className="people-card-sub">{bday}</span>}
                      </div>
                    </button>
                  </article>
                )
              })}
            </div>
          )}

          {renderAdvancedDetails()}
        </>
      )}
    </section>
  )
}
