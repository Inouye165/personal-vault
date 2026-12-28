import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  ArrowLeft,
  Calendar,
  Check,
  Eye,
  EyeOff,
  HelpCircle,
  Merge,
  Pencil,
  Pin,
  Scissors,
  Search,
  Trash2,
  Undo2,
  X
} from 'lucide-react'
import type {
  BirthdayPrecision,
  BirthdaySpec,
  IdentityDetailDto,
  IdentityKind,
  IdentityPhotoItemDto,
  IdentitySortOrder,
  IdentitySummaryDto,
  PeopleActionResponse,
  PeopleAddRelationshipRequest,
  PeopleAssignObservationRequest,
  PeopleMergeIdentitiesRequest,
  PeopleReclassifyIdentityRequest,
  PeopleReviewQueueItem,
  PeopleSetPhotoDateRequest,
  PeopleSplitObservationsRequest,
  PeopleUpdateIdentityRequest
} from '../../../../shared/validation/people-ipc-schemas'
import { MediaViewerModal } from '../MediaViewerModal'
import { DuplicateNameDialog } from './DuplicateNameDialog'
import { IdentityCorrectionModal } from './IdentityCorrectionModal'
import { LifeStoryView } from './LifeStoryView'
import { PhotoThumbnailImg, PortraitCropImage } from './PeopleMedia'
import {
  formatBirthdaySummary,
  formatSpeciesLabel,
  getIdentityHeading,
  getSubjectNoun,
  lookupDuplicateNamedIdentity,
  normalizeProfileName,
  RELATIONSHIP_PRESETS,
  SPECIES_PRESETS,
  toViewerPhotoItem
} from './people-utils'

export interface IdentityDetailViewProps {
  readonly detail: IdentityDetailDto
  readonly allIdentities: readonly IdentitySummaryDto[]
  readonly datedPhotos: readonly IdentityPhotoItemDto[]
  readonly unknownDatePhotos: readonly IdentityPhotoItemDto[]
  readonly totalDatedCount: number
  readonly totalUnknownDateCount: number
  readonly sortOrder: IdentitySortOrder
  readonly confirmedOnly: boolean
  readonly photosLoading: boolean
  readonly reviewItems: readonly PeopleReviewQueueItem[]
  readonly canUndo: boolean
  readonly onBack: () => void
  readonly onUndo: () => Promise<void>
  readonly onRefreshAll: () => Promise<void>
  readonly onSetSortOrder: (order: IdentitySortOrder) => void
  readonly onSetConfirmedOnly: (confirmedOnly: boolean) => void
  readonly onSubmitName: (identity: IdentitySummaryDto, name: string) => Promise<boolean>
  readonly onUpdateIdentity: (
    req: PeopleUpdateIdentityRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onAddRelationship: (
    req: PeopleAddRelationshipRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onRemoveRelationship: (relationshipId: number) => Promise<PeopleActionResponse | null>
  readonly onAssignObservation: (
    req: PeopleAssignObservationRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onBulkConfirmObservations: (
    observationIds: readonly string[],
    identityId: string
  ) => Promise<PeopleActionResponse | null>
  readonly onMergeIdentities: (
    req: PeopleMergeIdentitiesRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onReclassifyIdentity?: (
    req: PeopleReclassifyIdentityRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onOpenIdentity?: (identityId: string) => void
  readonly onSplitObservations: (
    req: PeopleSplitObservationsRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onDeleteIdentity: (identityId: string) => Promise<PeopleActionResponse | null>
  readonly onSetPhotoUserDate: (
    req: PeopleSetPhotoDateRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onFavoriteUpdated?: (fileLocationId: number, isFavorite: boolean) => void
  readonly onSearchInPhotos?: (identity: {
    identityId: string
    displayName: string
    kind: 'person' | 'pet'
    species: string
  }) => void
}

export function IdentityDetailView({
  detail,
  allIdentities,
  datedPhotos,
  unknownDatePhotos,
  totalDatedCount,
  totalUnknownDateCount,
  sortOrder,
  confirmedOnly,
  photosLoading,
  reviewItems,
  canUndo,
  onBack,
  onUndo,
  onRefreshAll,
  onSetSortOrder,
  onSetConfirmedOnly,
  onSubmitName,
  onUpdateIdentity,
  onAddRelationship,
  onRemoveRelationship,
  onAssignObservation,
  onBulkConfirmObservations,
  onMergeIdentities,
  onReclassifyIdentity,
  onOpenIdentity,
  onSplitObservations,
  onDeleteIdentity,
  onSetPhotoUserDate,
  onFavoriteUpdated,
  onSearchInPhotos
}: IdentityDetailViewProps): ReactElement {
  // Quick inline naming (unnamed prompt & named pencil rename)
  const [quickName, setQuickName] = useState('')
  const [quickSaving, setQuickSaving] = useState(false)
  const [detailSection, setDetailSection] = useState<'photos' | 'life_story'>('photos')
  const [quickNameError, setQuickNameError] = useState<string | null>(null)
  const [editingNamedTitle, setEditingNamedTitle] = useState(false)
  const quickInputRef = useRef<HTMLInputElement | null>(null)
  const quickSubmitInFlightRef = useRef(false)
  const profileSaveInFlightRef = useRef(false)

  // Advanced details ("Edit profile") state
  const [showProfileEditor, setShowProfileEditor] = useState(false)
  const [editName, setEditName] = useState('')
  const [editKind, setEditKind] = useState<IdentityKind>('person')
  const [editSpecies, setEditSpecies] = useState('human')
  const [editAliasesText, setEditAliasesText] = useState('')
  const [editBirthdayPrecision, setEditBirthdayPrecision] = useState<BirthdayPrecision>('unknown')
  const [editBirthdayIso, setEditBirthdayIso] = useState('')
  const [editBirthdayYear, setEditBirthdayYear] = useState('')
  const [editDeathDate, setEditDeathDate] = useState('')

  // Relationships
  const [relLabel, setRelLabel] = useState('Daughter')
  const [relCustomLabel, setRelCustomLabel] = useState('')
  const [relTargetId, setRelTargetId] = useState('')

  // Split / Merge / Delete
  const [splitMode, setSplitMode] = useState(false)
  const [splitObsIds, setSplitObsIds] = useState<readonly string[]>([])
  const [splitNewName, setSplitNewName] = useState('')
  const [splitSaving, setSplitSaving] = useState(false)
  const splitInFlightRef = useRef(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [mergeIntoId, setMergeIntoId] = useState('')
  const [showCorrectionModal, setShowCorrectionModal] = useState(false)
  const [correctionInitialMerge, setCorrectionInitialMerge] = useState(false)
  const [pendingDup, setPendingDup] = useState<{
    readonly proposedName: string
    readonly sourceIdentity: IdentitySummaryDto
    readonly existingIdentity: IdentitySummaryDto
    readonly combineLabel?: string
    readonly keepSeparateLabel?: string
    readonly sourceHeading?: string
    readonly onCombine: () => Promise<void>
    readonly onKeepSeparate: () => Promise<void>
  } | null>(null)

  // Reassign picker in Review Queue or Photo Card
  const [reassignObsId, setReassignObsId] = useState<string | null>(null)
  const [reassignTargetId, setReassignTargetId] = useState('')
  const [movePhotoObsId, setMovePhotoObsId] = useState<string | null>(null)
  const [movePhotoTargetId, setMovePhotoTargetId] = useState('')

  // Photo date editor
  const [dateEditFileId, setDateEditFileId] = useState<number | null>(null)
  const [datePrecision, setDatePrecision] = useState<
    'exact' | 'month' | 'year' | 'unreliable_exif'
  >('exact')
  const [dateFromInput, setDateFromInput] = useState('')
  const [dateLabelInput, setDateLabelInput] = useState('')

  // Media viewer
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)

  useEffect(() => {
    if (editingNamedTitle) {
      quickInputRef.current?.focus()
      quickInputRef.current?.select()
    }
  }, [editingNamedTitle])

  const allSelectedPhotos = useMemo(
    () => [...datedPhotos, ...unknownDatePhotos],
    [datedPhotos, unknownDatePhotos]
  )
  const viewerItems = useMemo(() => allSelectedPhotos.map(toViewerPhotoItem), [allSelectedPhotos])
  const otherIdentities = useMemo(
    () => allIdentities.filter((item) => item.id !== detail.id),
    [allIdentities, detail.id]
  )

  const rawHeading = getIdentityHeading(detail)
  const isSuggestionOnly =
    detail.isNamed && detail.confirmedCount === 0 && detail.needsReviewCount > 0
  const nameLabel = isSuggestionOnly ? `Might be ${rawHeading}?` : rawHeading
  const shortTargetName = detail.isNamed && detail.displayName ? detail.displayName : 'this profile'
  const subjectNoun = getSubjectNoun(detail.kind, detail.species)
  const birthdaySummary = formatBirthdaySummary(detail.birthday)
  const unconfirmedMatches = allSelectedPhotos.filter((p) => p.assignmentState === 'needs_review')

  const handleQuickNameSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (quickSaving || quickSubmitInFlightRef.current) return
    const trimmed = quickName.trim().replace(/\s+/g, ' ')
    if (!trimmed) {
      setQuickNameError('Please enter a name.')
      quickInputRef.current?.focus()
      return
    }
    quickSubmitInFlightRef.current = true
    setQuickSaving(true)
    setQuickNameError(null)
    try {
      const ok = await onSubmitName(detail, trimmed)
      if (ok) {
        setEditingNamedTitle(false)
      }
    } finally {
      quickSubmitInFlightRef.current = false
      setQuickSaving(false)
    }
  }

  const handleSaveProfileEdit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (profileSaveInFlightRef.current) return
    profileSaveInFlightRef.current = true
    try {
      const aliases = editAliasesText
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      const parsedYear = editBirthdayYear.trim()
        ? Number.parseInt(editBirthdayYear.trim(), 10)
        : null
      const validYear =
        parsedYear !== null &&
        Number.isInteger(parsedYear) &&
        parsedYear >= 1800 &&
        parsedYear <= 2100
          ? parsedYear
          : null
      const birthday: BirthdaySpec =
        editBirthdayPrecision === 'exact' || editBirthdayPrecision === 'approximate'
          ? {
              precision: editBirthdayPrecision,
              isoDate: editBirthdayIso.trim() || null
            }
          : editBirthdayPrecision === 'year'
            ? {
                precision: 'year',
                year: validYear
              }
            : { precision: 'unknown' }

      const cleanName = editName.trim().replace(/\s+/g, ' ')
      const updateReq: PeopleUpdateIdentityRequest = {
        identityId: detail.id,
        kind: editKind,
        species: editKind === 'person' ? 'human' : editSpecies.trim() || 'pet',
        displayName: cleanName || null,
        aliases,
        birthday,
        deathDateIso: editDeathDate.trim() || null
      }

      const nameOrKindChanged =
        normalizeProfileName(cleanName) !== normalizeProfileName(detail.displayName ?? '') ||
        editKind !== detail.kind

      if (cleanName && nameOrKindChanged) {
        const duplicate = await lookupDuplicateNamedIdentity(
          allIdentities,
          cleanName,
          detail.id,
          editKind
        )
        if (duplicate) {
          setPendingDup({
            proposedName: cleanName,
            sourceIdentity: detail,
            existingIdentity: duplicate,
            onCombine: async () => {
              const mergeRes = await onMergeIdentities({
                sourceIdentityId: detail.id,
                targetIdentityId: duplicate.id
              })
              setPendingDup(null)
              if (mergeRes?.success) {
                setShowProfileEditor(false)
              }
            },
            onKeepSeparate: async () => {
              const res = await onUpdateIdentity(updateReq)
              setPendingDup(null)
              if (res?.success) {
                setShowProfileEditor(false)
              }
            }
          })
          return
        }
      }

      const res = await onUpdateIdentity(updateReq)
      if (res?.success) {
        setShowProfileEditor(false)
      }
    } finally {
      profileSaveInFlightRef.current = false
    }
  }

  const handleAddRelationship = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const labelToUse = (relLabel === '__custom__' ? relCustomLabel : relLabel).trim()
    if (!labelToUse) return
    await onAddRelationship({
      identityId: detail.id,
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
    await onAssignObservation({
      observationId: item.observation.id,
      action,
      identityId:
        identityId !== undefined
          ? identityId
          : (detail.id ?? item.observation.suggestedIdentityId ?? null)
    })
  }

  const handleSavePhotoDate = async (fileLocationId: number): Promise<void> => {
    const cleanFrom = dateFromInput.trim()
    const isUnreliable = datePrecision === 'unreliable_exif'
    await onSetPhotoUserDate({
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

  const renderPhotoCard = (photo: IdentityPhotoItemDto, isUnknownDate: boolean): ReactElement => {
    const viewerPos = allSelectedPhotos.findIndex(
      (item) => item.observationId === photo.observationId
    )
    const isSelectedForSplit = splitObsIds.includes(photo.observationId)
    const isConfirmed = photo.assignmentState === 'confirmed'
    const isMovingThis = movePhotoObsId === photo.observationId

    return (
      <article key={photo.observationId} className="people-photo-card">
        <button
          type="button"
          className="people-photo-open-btn"
          aria-label={splitMode ? `Select ${photo.fileName}` : `Open ${photo.fileName}`}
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
            {isUnknownDate
              ? 'Date unknown'
              : (photo.captureDateDisplay ?? photo.captureDate ?? 'Dated')}
            {!isUnknownDate && photo.dateSource === 'user' ? ' (Entered)' : ''}
          </span>
          <span className={`people-state-dot people-state-${photo.assignmentState}`}>
            {isConfirmed
              ? 'Confirmed'
              : photo.assignmentState === 'auto_matched'
                ? 'Grouped'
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
              {!isConfirmed && (
                <button
                  type="button"
                  className="btn-link"
                  data-testid={`people-confirm-photo-${photo.observationId}`}
                  onClick={() =>
                    void onAssignObservation({
                      observationId: photo.observationId,
                      action: 'confirm',
                      identityId: detail.id
                    })
                  }
                >
                  Confirm {detail.isNamed && detail.displayName ? detail.displayName : 'match'}
                </button>
              )}

              {detail.preferredObservationId !== photo.observationId && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={() =>
                    void onUpdateIdentity({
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
                    dateEditFileId === photo.fileLocationId ? null : photo.fileLocationId
                  )
                  setDatePrecision(isUnknownDate ? 'exact' : 'exact')
                  setDateFromInput(photo.captureDate?.slice(0, 10) ?? '')
                }}
              >
                {isUnknownDate ? (
                  <>
                    <Calendar size={12} aria-hidden="true" />
                    <span>Add date</span>
                  </>
                ) : (
                  'Fix date'
                )}
              </button>

              {otherIdentities.length > 0 && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => {
                    setMovePhotoObsId(isMovingThis ? null : photo.observationId)
                    setMovePhotoTargetId('')
                  }}
                >
                  Move to…
                </button>
              )}

              <button
                type="button"
                className="btn-link"
                title="Separate this photo into its own group without touching the original file"
                onClick={() =>
                  void onSplitObservations({
                    observationIds: [photo.observationId],
                    kind: detail.kind,
                    species: detail.species,
                    displayName: null
                  })
                }
              >
                Separate group
              </button>

              <button
                type="button"
                className="btn-link"
                title="Remove from this profile only — your original photo file is never deleted"
                data-testid={`people-reject-photo-${photo.observationId}`}
                onClick={() =>
                  void onAssignObservation({
                    observationId: photo.observationId,
                    action: 'reject',
                    identityId: detail.id
                  })
                }
              >
                {detail.isNamed && detail.displayName
                  ? `This isn't ${detail.displayName}`
                  : `Not this ${subjectNoun}`}
              </button>
            </>
          )}
        </div>

        {isMovingThis && (
          <div className="people-reassign-picker">
            <select
              aria-label="Move photo to another person or pet"
              value={movePhotoTargetId}
              onChange={(e) => setMovePhotoTargetId(e.target.value)}
            >
              <option value="">Choose person or pet…</option>
              {otherIdentities.map((other) => (
                <option key={other.id} value={other.id}>
                  {getIdentityHeading(other)} ({other.photoCount})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!movePhotoTargetId}
              onClick={() => {
                if (movePhotoTargetId) {
                  void onAssignObservation({
                    observationId: photo.observationId,
                    action: 'reassign',
                    identityId: movePhotoTargetId
                  })
                  setMovePhotoObsId(null)
                }
              }}
            >
              Move
            </button>
          </div>
        )}

        {dateEditFileId === photo.fileLocationId && (
          <div className="people-date-popover">
            <p className="sub-text">
              Save a date note for this photo without modifying the original file.
            </p>
            <select
              aria-label="Date accuracy"
              value={datePrecision}
              onChange={(e) => {
                const nextPrec = e.target.value as 'exact' | 'month' | 'year' | 'unreliable_exif'
                setDatePrecision(nextPrec)
                if (nextPrec === 'unreliable_exif') {
                  setDateFromInput('')
                }
              }}
            >
              <option value="exact">Exact date</option>
              <option value="month">Approximate month</option>
              <option value="year">Approximate year</option>
              {!isUnknownDate && <option value="unreliable_exif">Camera date is wrong</option>}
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
  }

  return (
    <div className="people-detail-view" data-testid="people-detail-view">
      <div className="people-detail-topbar">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-testid="people-back-btn"
          onClick={onBack}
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
              onClick={() => void onUndo()}
            >
              <Undo2 size={14} aria-hidden="true" />
              <span>Undo</span>
            </button>
          )}
          {detail.isNamed && detail.displayName && onSearchInPhotos && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="people-search-in-photos-btn"
              onClick={() =>
                onSearchInPhotos({
                  identityId: detail.id,
                  displayName: detail.displayName!,
                  kind: detail.kind,
                  species: detail.species
                })
              }
            >
              <Search size={14} aria-hidden="true" />
              <span>Search in Photos</span>
            </button>
          )}
          <button
            type="button"
            className={`btn btn-sm ${detailSection === 'life_story' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="people-life-story-toggle-btn"
            aria-pressed={detailSection === 'life_story'}
            onClick={() =>
              setDetailSection((curr) => (curr === 'life_story' ? 'photos' : 'life_story'))
            }
          >
            <Calendar size={14} aria-hidden="true" />
            <span>{detailSection === 'life_story' ? 'Back to Photos' : 'Life Story'}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="people-fix-type-or-merge-btn"
            onClick={() => {
              setCorrectionInitialMerge(false)
              setShowCorrectionModal(true)
            }}
          >
            <Merge size={14} aria-hidden="true" />
            <span>Fix type or merge</span>
          </button>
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
            <span>{showProfileEditor ? 'Close details' : 'Edit profile'}</span>
          </button>
        </div>
      </div>

      <section className="people-detail-header-card">
        <div className="people-detail-portrait-wrap">
          <PortraitCropImage
            fileLocationId={detail.preferredFileLocationId}
            bbox={detail.preferredBbox}
            alt={nameLabel}
            fallbackLabel={detail.isNamed ? nameLabel : '?'}
            kind={detail.kind}
            sizePx={220}
          />
        </div>

        <div className="people-detail-summary">
          {!detail.isNamed ? (
            <form
              className="people-detail-unnamed-prompt"
              data-testid="people-detail-unnamed-form"
              onSubmit={(e) => void handleQuickNameSubmit(e)}
            >
              <div className="people-detail-title-row">
                <h2 data-testid="people-detail-name">Who is this?</h2>
                <span className="people-kind-pill">
                  {formatSpeciesLabel(detail.kind, detail.species)}
                </span>
              </div>
              <div className="people-detail-inline-name-row">
                <input
                  ref={quickInputRef}
                  type="text"
                  value={quickName}
                  maxLength={120}
                  disabled={quickSaving}
                  aria-label={`Enter a name for this ${subjectNoun}`}
                  data-testid="people-detail-name-input"
                  placeholder={`Enter a name (e.g., ${detail.kind === 'pet' ? 'Dobby' : 'Barack Obama'})`}
                  onChange={(e) => {
                    setQuickName(e.target.value)
                    if (quickNameError) setQuickNameError(null)
                  }}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  data-testid="people-detail-save-name-btn"
                  disabled={quickSaving || !quickName.trim()}
                >
                  {quickSaving ? 'Saving…' : 'Save'}
                </button>
              </div>
              {quickNameError && (
                <span className="people-inline-error" role="alert">
                  {quickNameError}
                </span>
              )}
            </form>
          ) : (
            <div className="people-detail-title-row">
              {!editingNamedTitle ? (
                <>
                  <h2 data-testid="people-detail-name">{nameLabel}</h2>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="people-detail-rename-btn"
                    aria-label="Rename"
                    onClick={() => {
                      setQuickName(detail.displayName ?? '')
                      setQuickNameError(null)
                      setEditingNamedTitle(true)
                    }}
                  >
                    <Pencil size={13} aria-hidden="true" />
                    <span>Rename</span>
                  </button>
                </>
              ) : (
                <form
                  className="people-detail-inline-name-row"
                  onSubmit={(e) => void handleQuickNameSubmit(e)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setEditingNamedTitle(false)
                    }
                  }}
                >
                  <input
                    ref={quickInputRef}
                    type="text"
                    value={quickName}
                    maxLength={120}
                    disabled={quickSaving}
                    aria-label="Edit name"
                    data-testid="people-detail-name-input"
                    onChange={(e) => setQuickName(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    data-testid="people-detail-save-name-btn"
                    disabled={quickSaving || !quickName.trim()}
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setEditingNamedTitle(false)}
                  >
                    Cancel
                  </button>
                </form>
              )}
              <span className="people-kind-pill">
                {formatSpeciesLabel(detail.kind, detail.species)}
              </span>
              {!detail.recognitionEnabled && (
                <span className="people-muted-pill">Recognition paused</span>
              )}
              {detail.isHidden && <span className="people-muted-pill">Hidden</span>}
            </div>
          )}

          <p className="sub-text">
            {detail.photoCount} {detail.photoCount === 1 ? 'photo' : 'photos'}
            {detail.confirmedCount > 0 ? ` (${detail.confirmedCount} confirmed)` : ''}
            {birthdaySummary ? ` · ${birthdaySummary}` : ''}
            {detail.deathDateIso ? ` · Passed ${detail.deathDateIso}` : ''}
          </p>

          {detail.isNamed &&
            detail.photoCount > detail.confirmedCount &&
            allSelectedPhotos.length > 0 && (
              <p className="sub-text" data-testid="identity-confirm-more-hint">
                {detail.confirmedCount === 0
                  ? `Confirm a photo below so Personal Vault can match ${shortTargetName} in new photos without guessing from unconfirmed groupings.`
                  : `${detail.confirmedCount} ${detail.confirmedCount === 1 ? 'photo is' : 'photos are'} confirmed to guide matching. Confirming a few more photos below helps Personal Vault recognize ${shortTargetName} accurately without accidentally including lookalikes.`}
              </p>
            )}

          {(detail.mismatchedObservationCount ?? 0) > 0 && onReclassifyIdentity && (
            <div className="notice" role="status" data-testid="identity-mixed-modality-notice">
              <span>
                {detail.mismatchedObservationCount}{' '}
                {detail.mismatchedObservationCount === 1 ? 'photo detection' : 'photo detections'}{' '}
                under {nameLabel} came from a different type (person vs. pet). You can align them
                cleanly with {formatSpeciesLabel(detail.kind, detail.species)} without losing any
                photos.
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                data-testid="identity-align-mixed-btn"
                onClick={() => {
                  setCorrectionInitialMerge(false)
                  setShowCorrectionModal(true)
                }}
              >
                Review &amp; fix
              </button>
            </div>
          )}

          {detail.aliases.length > 0 && (
            <p className="sub-text">Also called: {detail.aliases.map((a) => a.alias).join(', ')}</p>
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
                    onClick={() => void onRemoveRelationship(rel.id)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="people-quick-controls">
            {detail.isNamed && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="identity-pin-home-btn"
                aria-pressed={Boolean(detail.isPinned)}
                onClick={() =>
                  void onUpdateIdentity({
                    identityId: detail.id,
                    isPinned: !detail.isPinned
                  })
                }
              >
                <Pin size={14} aria-hidden="true" />
                <span>{detail.isPinned ? 'Pinned to Home' : 'Pin to Home'}</span>
              </button>
            )}

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                void onUpdateIdentity({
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
                  void onUpdateIdentity({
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
                void onUpdateIdentity({
                  identityId: detail.id,
                  recognitionEnabled: !detail.recognitionEnabled
                })
              }
            >
              <span>
                {detail.recognitionEnabled ? 'Pause matching for this profile' : 'Resume matching'}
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
                      void onMergeIdentities({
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
                  onClick={() => void onDeleteIdentity(detail.id)}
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
          <h3>More profile details</h3>
          <div className="people-form-grid">
            <label>
              <span>Name or nickname</span>
              <input
                type="text"
                maxLength={120}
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
              <span className="sub-text" style={{ fontSize: '12px' }}>
                Optional — helps Personal Vault recognize {shortTargetName} at different ages, from
                puppyhood or childhood through later years.
              </span>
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
            <select
              aria-label="Relationship label"
              value={relLabel}
              onChange={(e) => setRelLabel(e.target.value)}
            >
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
                maxLength={80}
                aria-label="Custom relationship label"
                value={relCustomLabel}
                placeholder="Enter relationship label"
                onChange={(e) => setRelCustomLabel(e.target.value)}
              />
            )}
            <select
              aria-label="Related person or pet"
              value={relTargetId}
              onChange={(e) => setRelTargetId(e.target.value)}
            >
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

      {detailSection === 'life_story' && (
        <LifeStoryView
          identityId={detail.id}
          displayName={nameLabel}
          confirmedOnly={confirmedOnly}
          onOpenPhoto={(fileLocationId) => {
            const idx = viewerItems.findIndex((item) => item.id === fileLocationId)
            if (idx >= 0) {
              setViewerIndex(idx)
            }
          }}
        />
      )}

      {detailSection === 'photos' && reviewItems.length > 0 && (
        <section className="people-review-section" data-testid="people-review-section">
          <div className="people-section-header">
            <div>
              <h3>Needs your confirmation ({reviewItems.length})</h3>
              <p className="sub-text">
                We found photos that might belong to {shortTargetName}. Please check them.
              </p>
            </div>
            {reviewItems.length > 1 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="people-bulk-confirm-btn"
                onClick={() =>
                  void onBulkConfirmObservations(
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
                  : detail.displayName
                    ? `This isn't ${detail.displayName}`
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
                            void onAssignObservation({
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

      {detailSection === 'photos' && (
        <section className="people-gallery-controls">
          <div className="people-gallery-filter-group">
            <label className="people-inline-label">
              <span>Order:</span>
              <select
                data-testid="people-sort-select"
                value={sortOrder}
                onChange={(e) => onSetSortOrder(e.target.value as 'oldest_first' | 'newest_first')}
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
                onChange={(e) => onSetConfirmedOnly(e.target.checked)}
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
                  maxLength={120}
                  aria-label="Optional name for new profile"
                  placeholder="Optional name for new profile"
                  value={splitNewName}
                  onChange={(e) => setSplitNewName(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="people-split-submit-btn"
                  disabled={splitSaving}
                  onClick={() => {
                    if (splitSaving || splitInFlightRef.current) return
                    splitInFlightRef.current = true
                    setSplitSaving(true)
                    const cleanName = splitNewName.trim().replace(/\s+/g, ' ')
                    const runSplit = async (): Promise<void> => {
                      const res = await onSplitObservations({
                        observationIds: [...splitObsIds],
                        kind: detail.kind,
                        species: detail.species,
                        displayName: cleanName || null
                      })
                      if (res?.success) {
                        setSplitMode(false)
                        setSplitObsIds([])
                        setSplitNewName('')
                      }
                    }

                    void (async () => {
                      if (cleanName) {
                        const duplicate = await lookupDuplicateNamedIdentity(
                          allIdentities,
                          cleanName,
                          '',
                          detail.kind
                        )
                        if (duplicate) {
                          const firstPhoto =
                            [...datedPhotos, ...unknownDatePhotos].find((p) =>
                              splitObsIds.includes(p.observationId)
                            ) ?? null
                          const splitPreview: IdentitySummaryDto = {
                            ...detail,
                            id: '__split__',
                            displayName: cleanName,
                            isNamed: true,
                            preferredObservationId: firstPhoto?.observationId ?? null,
                            preferredFileLocationId:
                              firstPhoto?.fileLocationId ?? detail.preferredFileLocationId,
                            preferredBbox: firstPhoto?.bbox ?? detail.preferredBbox,
                            photoCount: splitObsIds.length,
                            confirmedCount: splitObsIds.length,
                            needsReviewCount: 0
                          }
                          setPendingDup({
                            proposedName: cleanName,
                            sourceIdentity: splitPreview,
                            existingIdentity: duplicate,
                            sourceHeading: 'Selected photos',
                            combineLabel: 'Move selected photos into existing profile',
                            keepSeparateLabel: 'Create separate profile',
                            onCombine: async () => {
                              await onBulkConfirmObservations([...splitObsIds], duplicate.id)
                              setPendingDup(null)
                              setSplitMode(false)
                              setSplitObsIds([])
                              setSplitNewName('')
                              await onRefreshAll()
                            },
                            onKeepSeparate: async () => {
                              setPendingDup(null)
                              await runSplit()
                            }
                          })
                          return
                        }
                      }
                      await runSplit()
                    })().finally(() => {
                      splitInFlightRef.current = false
                      setSplitSaving(false)
                    })
                  }}
                >
                  Move {splitObsIds.length} to new profile
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {detailSection === 'photos' && photosLoading && (
        <div className="notice" role="status">
          Loading photos…
        </div>
      )}

      {detailSection === 'photos' && !photosLoading && allSelectedPhotos.length === 0 && (
        <div className="notice">
          No photos matched right now. Open any photo in Photos and click &ldquo;Tag person or
          pet&rdquo; to add one manually.
        </div>
      )}

      {detailSection === 'photos' && datedPhotos.length > 0 && (
        <section className="people-photo-section" data-testid="people-dated-photos-section">
          <h3>Dated photos ({totalDatedCount})</h3>
          <div className="people-photo-grid">
            {datedPhotos.map((photo) => renderPhotoCard(photo, false))}
          </div>
        </section>
      )}

      {detailSection === 'photos' && unknownDatePhotos.length > 0 && (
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
            {unknownDatePhotos.map((photo) => renderPhotoCard(photo, true))}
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
          void onRefreshAll()
        }}
        onOpenDetails={() => setViewerIndex(null)}
        onPeopleUpdated={() => void onRefreshAll()}
        onFavoriteUpdated={(id, isFavorite) => {
          onFavoriteUpdated?.(id, isFavorite)
          void onRefreshAll()
        }}
      />

      {pendingDup && (
        <DuplicateNameDialog
          proposedName={pendingDup.proposedName}
          sourceIdentity={pendingDup.sourceIdentity}
          existingIdentity={pendingDup.existingIdentity}
          combineLabel={pendingDup.combineLabel}
          keepSeparateLabel={pendingDup.keepSeparateLabel}
          sourceHeading={pendingDup.sourceHeading}
          onCombine={pendingDup.onCombine}
          onKeepSeparate={pendingDup.onKeepSeparate}
          onCancel={() => setPendingDup(null)}
        />
      )}

      {showCorrectionModal && (
        <IdentityCorrectionModal
          sourceIdentity={detail}
          allIdentities={allIdentities}
          initialMergeMode={correctionInitialMerge}
          onReclassify={
            onReclassifyIdentity ??
            (async (req) =>
              onUpdateIdentity({
                identityId: req.identityId,
                kind: req.kind,
                species: req.species
              }))
          }
          onMerge={onMergeIdentities}
          onOpenTarget={(targetId) => onOpenIdentity?.(targetId)}
          onClose={() => setShowCorrectionModal(false)}
        />
      )}
    </div>
  )
}
