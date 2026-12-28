import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { AlertTriangle, Check, Merge, X } from 'lucide-react'
import type {
  IdentityDetailDto,
  IdentityKind,
  IdentitySummaryDto,
  PeopleActionResponse,
  PeopleMergeIdentitiesRequest,
  PeoplePreviewMergeResponse,
  PeopleReclassifyIdentityRequest
} from '../../../../shared/validation/people-ipc-schemas'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import { PortraitCropImage } from './PeopleMedia'
import {
  formatSpeciesLabel,
  getIdentityHeading,
  normalizeProfileName,
  SPECIES_PRESETS
} from './people-utils'

export interface IdentityCorrectionModalProps {
  readonly sourceIdentity: IdentitySummaryDto
  readonly allIdentities: readonly IdentitySummaryDto[]
  readonly initialMergeMode?: boolean
  readonly initialTargetId?: string
  readonly onReclassify: (
    req: PeopleReclassifyIdentityRequest
  ) => Promise<PeopleActionResponse | null>
  readonly onMerge: (req: PeopleMergeIdentitiesRequest) => Promise<PeopleActionResponse | null>
  readonly onClose: () => void
  readonly onOpenTarget?: (targetId: string) => void
}

/**
 * Consumer-friendly workflow to fix an identity's Person/Pet classification
 * (and pet species) or merge it into another identity after reviewing photos
 * to avoid duplicates or wrong associations.
 */
export function IdentityCorrectionModal({
  sourceIdentity,
  allIdentities,
  initialMergeMode = false,
  initialTargetId = '',
  onReclassify,
  onMerge,
  onClose,
  onOpenTarget
}: IdentityCorrectionModalProps): ReactElement {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [kind, setKind] = useState<IdentityKind>(sourceIdentity.kind)
  const [species, setSpecies] = useState<string>(
    sourceIdentity.kind === 'pet' ? sourceIdentity.species || 'dog' : 'dog'
  )
  const [mergeEnabled, setMergeEnabled] = useState(initialMergeMode)
  const [targetId, setTargetId] = useState(initialTargetId)
  const [preview, setPreview] = useState<PeoplePreviewMergeResponse | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [excludedObsIds, setExcludedObsIds] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const submitInFlightRef = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const candidates = useMemo(() => {
    const srcNorm = normalizeProfileName(sourceIdentity.displayName ?? '')
    return allIdentities
      .filter((item) => item.id !== sourceIdentity.id)
      .sort((a, b) => {
        const aSameName = srcNorm && normalizeProfileName(a.displayName ?? '') === srcNorm ? 1 : 0
        const bSameName = srcNorm && normalizeProfileName(b.displayName ?? '') === srcNorm ? 1 : 0
        if (aSameName !== bSameName) return bSameName - aSameName
        if (a.isNamed !== b.isNamed) return a.isNamed ? -1 : 1
        return b.photoCount - a.photoCount
      })
  }, [allIdentities, sourceIdentity.id, sourceIdentity.displayName])

  const selectedTarget = useMemo(
    () => candidates.find((c) => c.id === targetId) ?? null,
    [candidates, targetId]
  )

  useFocusTrap({
    isOpen: true,
    isModal: true,
    isActive: true,
    containerRef: cardRef,
    onClose: () => {
      if (!saving) onClose()
    }
  })

  useEffect(() => {
    if (!mergeEnabled || !targetId) {
      return
    }
    if (typeof window.api?.previewIdentityMerge !== 'function') {
      return
    }
    let cancelled = false
    const loadPreview = async (): Promise<void> => {
      setPreviewLoading(true)
      setError(null)
      try {
        const res = await window.api!.previewIdentityMerge({
          sourceIdentityId: sourceIdentity.id,
          targetIdentityId: targetId,
          limit: 200
        })
        if (cancelled) return
        setPreview(res)
        setExcludedObsIds(new Set())
        setKind(res.target.kind)
        if (res.target.kind === 'pet') {
          setSpecies(res.target.species || 'dog')
        }
      } catch (err: unknown) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : 'Unable to load merge preview.')
      } finally {
        if (!cancelled) setPreviewLoading(false)
      }
    }
    void loadPreview()
    return () => {
      cancelled = true
    }
  }, [mergeEnabled, targetId, sourceIdentity.id])

  const toggleExcluded = (obsId: string): void => {
    setExcludedObsIds((prev) => {
      const next = new Set(prev)
      if (next.has(obsId)) next.delete(obsId)
      else next.add(obsId)
      return next
    })
  }

  const handleConfirm = async (): Promise<void> => {
    if (saving || submitInFlightRef.current) return
    submitInFlightRef.current = true
    setError(null)
    setSaving(true)
    try {
      if (mergeEnabled) {
        if (!targetId) {
          setError('Choose who these photos should belong to.')
          return
        }
        const res = await onMerge({
          sourceIdentityId: sourceIdentity.id,
          targetIdentityId: targetId,
          excludeObservationIds: excludedObsIds.size > 0 ? Array.from(excludedObsIds) : undefined,
          targetKind: kind,
          targetSpecies: kind === 'person' ? 'human' : species || 'dog'
        })
        if (res?.success) {
          onOpenTarget?.(targetId)
          onClose()
        }
        return
      }

      const res = await onReclassify({
        identityId: sourceIdentity.id,
        kind,
        species: kind === 'person' ? 'human' : species || 'dog'
      })
      if (res?.success) {
        onClose()
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not save this correction.')
    } finally {
      submitInFlightRef.current = false
      setSaving(false)
    }
  }

  const sourceLabel = getIdentityHeading(sourceIdentity)
  const sourceTypeLabel = formatSpeciesLabel(sourceIdentity.kind, sourceIdentity.species)
  const mismatchedCount = (sourceIdentity as IdentityDetailDto).mismatchedObservationCount ?? 0

  return (
    <div
      className="people-modal-backdrop"
      role="presentation"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !saving) {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div
        ref={cardRef}
        className="people-modal-card people-correction-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="identity-correction-title"
        data-testid="identity-correction-modal"
        tabIndex={-1}
      >
        <div className="people-correction-header">
          <div>
            <h3 id="identity-correction-title">Fix type or merge &ldquo;{sourceLabel}&rdquo;</h3>
            <p className="sub-text">
              Currently listed as <strong>{sourceTypeLabel}</strong> · {sourceIdentity.photoCount}{' '}
              {sourceIdentity.photoCount === 1 ? 'photo' : 'photos'}. Your names, correct photo
              associations, and review history will be kept. You can undo this change.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        {error && (
          <div className="notice notice-error" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="people-correction-section">
          <div className="people-correction-label">Is this a person or a pet?</div>
          <div className="people-kind-toggle-row" role="group" aria-label="Classification">
            <button
              type="button"
              className={`btn btn-sm ${kind === 'person' ? 'btn-primary' : 'btn-secondary'}`}
              aria-pressed={kind === 'person'}
              data-testid="correction-kind-person"
              onClick={() => setKind('person')}
            >
              Person
            </button>
            <button
              type="button"
              className={`btn btn-sm ${kind === 'pet' ? 'btn-primary' : 'btn-secondary'}`}
              aria-pressed={kind === 'pet'}
              data-testid="correction-kind-pet"
              onClick={() => setKind('pet')}
            >
              Pet
            </button>
            {kind === 'pet' && (
              <label className="people-inline-label">
                <span>Species:</span>
                <select
                  aria-label="Pet species"
                  data-testid="correction-species-select"
                  value={species}
                  onChange={(e) => setSpecies(e.target.value)}
                >
                  {SPECIES_PRESETS.map((sp) => (
                    <option key={sp} value={sp}>
                      {sp.charAt(0).toUpperCase() + sp.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {!mergeEnabled && mismatchedCount > 0 && (
            <p className="sub-text" data-testid="correction-mixed-note">
              {mismatchedCount} {mismatchedCount === 1 ? 'photo detection' : 'photo detections'} in
              this profile came from the other type (person vs. pet). Saving will update them to
              match {kind === 'person' ? 'Person' : formatSpeciesLabel('pet', species)} without
              mixing incompatible recognition data.
            </p>
          )}
        </div>

        {candidates.length > 0 && (
          <div className="people-correction-section">
            <label className="people-checkbox-label">
              <input
                type="checkbox"
                checked={mergeEnabled}
                data-testid="correction-merge-toggle"
                onChange={(e) => {
                  const checked = e.target.checked
                  setMergeEnabled(checked)
                  if (!checked) {
                    setPreview(null)
                    setExcludedObsIds(new Set())
                  }
                }}
              />
              <span>These are the same person or pet.</span>
            </label>

            {mergeEnabled && (
              <div className="people-correction-merge-body">
                <label className="people-field-block">
                  <span className="people-correction-label">
                    Who should these photos belong to?
                  </span>
                  <select
                    data-testid="correction-target-select"
                    value={targetId}
                    onChange={(e) => {
                      const nextId = e.target.value
                      setTargetId(nextId)
                      if (!nextId) {
                        setPreview(null)
                        setExcludedObsIds(new Set())
                      }
                    }}
                  >
                    <option value="">Choose an existing profile…</option>
                    {candidates.map((cand) => (
                      <option key={cand.id} value={cand.id}>
                        {getIdentityHeading(cand)} ({formatSpeciesLabel(cand.kind, cand.species)} ·{' '}
                        {cand.photoCount} {cand.photoCount === 1 ? 'photo' : 'photos'})
                      </option>
                    ))}
                  </select>
                </label>

                {selectedTarget && preview?.isCrossKind && (
                  <div className="notice" role="status" data-testid="correction-cross-kind-notice">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>
                      You are combining a <strong>{sourceTypeLabel}</strong> group into{' '}
                      <strong>
                        {getIdentityHeading(selectedTarget)} ({formatSpeciesLabel(kind, species)})
                      </strong>
                      . Recognition data will be kept separate and re-checked safely in the
                      background.
                    </span>
                  </div>
                )}

                {previewLoading && <p className="sub-text">Loading photos to review…</p>}

                {preview && !previewLoading && (
                  <div className="people-merge-review" data-testid="correction-merge-review">
                    <div className="people-merge-review-header">
                      <strong>Review photos before merging</strong>
                      <span className="sub-text">
                        {preview.items.length - excludedObsIds.size} selected
                        {preview.duplicatePhotoCount > 0
                          ? ` · ${preview.duplicatePhotoCount} already in ${getIdentityHeading(preview.target)} (won’t be duplicated)`
                          : ''}
                      </span>
                    </div>
                    <p className="sub-text">
                      Uncheck any photo that doesn&apos;t belong to{' '}
                      {getIdentityHeading(preview.target)}. Unchecked photos will be left untagged
                      and won&apos;t be auto-added here.
                    </p>
                    <div className="people-merge-review-grid">
                      {preview.items.map((item) => {
                        const isExcluded = excludedObsIds.has(item.observationId)
                        return (
                          <label
                            key={item.observationId}
                            className={`people-merge-review-item ${isExcluded ? 'is-excluded' : ''}`}
                          >
                            <input
                              type="checkbox"
                              checked={!isExcluded}
                              data-testid={`merge-review-check-${item.observationId}`}
                              onChange={() => toggleExcluded(item.observationId)}
                            />
                            <div className="people-merge-review-thumb">
                              <PortraitCropImage
                                fileLocationId={item.fileLocationId}
                                bbox={item.bbox}
                                alt={item.fileName}
                                fallbackLabel="?"
                                kind={sourceIdentity.kind}
                                sizePx={72}
                              />
                            </div>
                            <span className="people-merge-review-name" title={item.fileName}>
                              {item.fileName}
                            </span>
                            {item.alreadyInTarget && (
                              <span className="people-muted-pill">Already included</span>
                            )}
                          </label>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <div className="people-modal-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="correction-confirm-btn"
            disabled={saving || (mergeEnabled && !targetId)}
            onClick={() => void handleConfirm()}
          >
            {mergeEnabled ? (
              <Merge size={14} aria-hidden="true" />
            ) : (
              <Check size={14} aria-hidden="true" />
            )}
            <span>
              {saving
                ? 'Saving…'
                : mergeEnabled
                  ? selectedTarget
                    ? `Combine into ${getIdentityHeading(selectedTarget)}`
                    : 'Combine profiles'
                  : 'Save classification'}
            </span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={saving}
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
