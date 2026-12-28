import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ArrowLeft, ArrowRight, SkipForward, X } from 'lucide-react'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import type {
  IdentityPhotoItemDto,
  IdentitySummaryDto
} from '../../../../shared/validation/people-ipc-schemas'
import { PhotoThumbnailImg, PortraitCropImage } from './PeopleMedia'
import { formatSpeciesLabel, getSubjectNoun } from './people-utils'

export interface GuidedNamingModalProps {
  readonly unnamedIdentities: readonly IdentitySummaryDto[]
  readonly onSubmitName: (identity: IdentitySummaryDto, name: string) => Promise<boolean>
  readonly onClose: () => void
}

export function GuidedNamingModal({
  unnamedIdentities,
  onSubmitName,
  onClose
}: GuidedNamingModalProps): ReactElement | null {
  const [queue] = useState<readonly IdentitySummaryDto[]>(() =>
    [...unnamedIdentities].sort(
      (a, b) => b.photoCount - a.photoCount || a.createdAtMs - b.createdAtMs
    )
  )
  const [index, setIndex] = useState(0)
  const [draftName, setDraftName] = useState('')
  const [saving, setSaving] = useState(false)
  const [validationMsg, setValidationMsg] = useState<string | null>(null)
  const [samplePhotosState, setSamplePhotosState] = useState<{
    readonly identityId: string
    readonly photos: readonly IdentityPhotoItemDto[]
  } | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const submitInFlightRef = useRef(false)

  const current = queue[index] ?? null
  useFocusTrap({
    isOpen: Boolean(current),
    isModal: Boolean(current),
    isActive: Boolean(current),
    containerRef: cardRef,
    onClose: () => {
      if (!saving) onClose()
    }
  })
  const samplePhotos = useMemo(
    () => (current && samplePhotosState?.identityId === current.id ? samplePhotosState.photos : []),
    [current, samplePhotosState]
  )

  const extraSamples = useMemo(() => {
    if (!current) return []
    return samplePhotos
      .filter((p) => p.fileLocationId !== current.preferredFileLocationId)
      .slice(0, 4)
  }, [samplePhotos, current])

  useEffect(() => {
    let cancelled = false
    if (!current || !window.api?.getIdentityPhotos) {
      return
    }
    const targetId = current.id
    void window.api
      .getIdentityPhotos({ identityId: targetId, sortOrder: 'oldest_first', limit: 6 })
      .then((res) => {
        if (cancelled) return
        setSamplePhotosState({
          identityId: targetId,
          photos: [...res.datedPhotos, ...res.unknownDatePhotos]
        })
      })
      .catch(() => {
        if (!cancelled) setSamplePhotosState({ identityId: targetId, photos: [] })
      })
    return () => {
      cancelled = true
    }
  }, [current])

  useEffect(() => {
    inputRef.current?.focus()
  }, [index])

  if (!current) {
    return null
  }

  const speciesLabel = formatSpeciesLabel(current.kind, current.species)
  const subjectNoun = getSubjectNoun(current.kind, current.species)
  const photoWord = current.photoCount === 1 ? 'photo' : 'photos'

  const advanceOrFinish = (): void => {
    setDraftName('')
    setValidationMsg(null)
    if (index + 1 < queue.length) {
      setIndex((i) => i + 1)
    } else {
      onClose()
    }
  }

  const handleSaveAndNext = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (saving || submitInFlightRef.current) return
    const trimmed = draftName.trim().replace(/\s+/g, ' ')
    if (!trimmed) {
      setValidationMsg('Enter a name or click Skip to move to the next one.')
      inputRef.current?.focus()
      return
    }
    submitInFlightRef.current = true
    setSaving(true)
    setValidationMsg(null)
    try {
      const saved = await onSubmitName(current, trimmed)
      if (saved) {
        advanceOrFinish()
      }
    } finally {
      submitInFlightRef.current = false
      setSaving(false)
    }
  }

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
        className="people-modal-card people-guided-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="people-guided-title"
        data-testid="people-guided-naming-modal"
        tabIndex={-1}
      >
        <div className="people-guided-header">
          <div>
            <h3 id="people-guided-title">Who is this {subjectNoun}?</h3>
            <p className="sub-text" data-testid="people-guided-progress">
              {index + 1} of {queue.length} unnamed · {speciesLabel} · {current.photoCount}{' '}
              {photoWord}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="people-guided-done-btn"
            disabled={saving}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
            <span>Done</span>
          </button>
        </div>

        <div className="people-guided-media">
          <div className="people-guided-portrait">
            <PortraitCropImage
              fileLocationId={current.preferredFileLocationId}
              bbox={current.preferredBbox}
              alt={`Unnamed ${subjectNoun}`}
              fallbackLabel="?"
              kind={current.kind}
              sizePx={220}
            />
          </div>

          {extraSamples.length > 0 && (
            <div className="people-guided-samples" aria-label="Additional photos in this group">
              {extraSamples.map((photo) => (
                <div key={photo.observationId} className="people-guided-sample-thumb">
                  <PhotoThumbnailImg photo={photo} alt={photo.fileName} />
                </div>
              ))}
            </div>
          )}
        </div>

        <form className="people-guided-form" onSubmit={(e) => void handleSaveAndNext(e)}>
          <input
            ref={inputRef}
            type="text"
            value={draftName}
            maxLength={120}
            disabled={saving}
            aria-label={`Name for this ${subjectNoun}`}
            data-testid="people-guided-name-input"
            placeholder={`Enter a name (e.g., ${current.kind === 'pet' ? 'Dobby' : 'Alexandria'})`}
            onChange={(e) => {
              setDraftName(e.target.value)
              if (validationMsg) setValidationMsg(null)
            }}
          />
          {validationMsg && (
            <span className="people-inline-error" role="alert">
              {validationMsg}
            </span>
          )}

          <div className="people-guided-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="people-guided-back-btn"
              disabled={index === 0 || saving}
              onClick={() => {
                setDraftName('')
                setValidationMsg(null)
                setIndex((i) => Math.max(0, i - 1))
              }}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>Back</span>
            </button>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="people-guided-skip-btn"
              disabled={saving}
              onClick={advanceOrFinish}
            >
              <SkipForward size={14} aria-hidden="true" />
              <span>Skip</span>
            </button>

            <button
              type="submit"
              className="btn btn-primary btn-sm"
              data-testid="people-guided-save-next-btn"
              disabled={saving || !draftName.trim()}
            >
              <span>
                {saving ? 'Saving…' : index + 1 < queue.length ? 'Save & next' : 'Save & finish'}
              </span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
