import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Plus } from 'lucide-react'
import type { IdentitySummaryDto } from '../../../../shared/validation/people-ipc-schemas'
import { PortraitCropImage } from './PeopleMedia'
import {
  formatBirthdaySummary,
  formatSpeciesLabel,
  getIdentityHeading,
  getSubjectNoun
} from './people-utils'

export interface PeopleCardProps {
  readonly identity: IdentitySummaryDto
  readonly mergeMode: boolean
  readonly isSelectedForMerge: boolean
  readonly onOpenOrToggleMerge: (identityId: string) => void
  readonly onSubmitName: (identity: IdentitySummaryDto, name: string) => Promise<boolean>
}

export function PeopleCard({
  identity,
  mergeMode,
  isSelectedForMerge,
  onOpenOrToggleMerge,
  onSubmitName
}: PeopleCardProps): ReactElement {
  const [editing, setEditing] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [validationMsg, setValidationMsg] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const addBtnRef = useRef<HTMLButtonElement | null>(null)
  const saveInFlightRef = useRef(false)

  const heading = getIdentityHeading(identity)
  const speciesLabel = formatSpeciesLabel(identity.kind, identity.species)
  const subjectNoun = getSubjectNoun(identity.kind, identity.species)
  const bday = formatBirthdaySummary(identity.birthday)
  const photoLabel = `${identity.photoCount} ${identity.photoCount === 1 ? 'photo' : 'photos'}`

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
    }
  }, [editing])

  const handleCancel = (): void => {
    setEditing(false)
    setDraftName('')
    setValidationMsg(null)
    requestAnimationFrame(() => addBtnRef.current?.focus())
  }

  const handleSave = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (saving || saveInFlightRef.current) return
    const trimmed = draftName.trim().replace(/\s+/g, ' ')
    if (!trimmed) {
      setValidationMsg('Enter a name first.')
      inputRef.current?.focus()
      return
    }
    saveInFlightRef.current = true
    setSaving(true)
    setValidationMsg(null)
    try {
      const saved = await onSubmitName(identity, trimmed)
      if (saved) {
        setEditing(false)
        setDraftName('')
      }
    } finally {
      saveInFlightRef.current = false
      setSaving(false)
    }
  }

  const hasSuggestionsOnly =
    identity.isNamed && identity.confirmedCount === 0 && identity.needsReviewCount > 0
  const displayHeading = hasSuggestionsOnly ? `Might be ${heading}?` : heading

  return (
    <article
      className={`people-card ${!identity.isNamed ? 'is-unnamed' : ''} ${
        isSelectedForMerge ? 'is-merge-selected' : ''
      }`}
      data-testid={`people-card-${identity.id}`}
    >
      <button
        type="button"
        className="people-card-btn"
        aria-label={
          mergeMode
            ? `Select ${displayHeading} (${photoLabel}) to merge`
            : `Open ${displayHeading} (${photoLabel})${
                identity.needsReviewCount > 0
                  ? `, ${identity.needsReviewCount} suggested to review`
                  : identity.confirmedCount > 0
                    ? ', confirmed'
                    : ''
              }`
        }
        onClick={() => onOpenOrToggleMerge(identity.id)}
      >
        <div className="people-card-portrait">
          <PortraitCropImage
            fileLocationId={identity.preferredFileLocationId}
            bbox={identity.preferredBbox}
            alt={displayHeading}
            fallbackLabel={identity.isNamed ? heading : '?'}
            kind={identity.kind}
            sizePx={180}
          />
          {identity.needsReviewCount > 0 && (
            <span className="people-card-review-badge">{identity.needsReviewCount} to review</span>
          )}
        </div>
        <div className="people-card-body">
          <strong className="people-card-name" title={displayHeading}>
            {identity.isNamed ? displayHeading : 'Who is this?'}
          </strong>
          <span className="people-card-meta">
            {speciesLabel} · {photoLabel}
          </span>
          {bday && <span className="people-card-sub">{bday}</span>}
        </div>
      </button>

      {!identity.isNamed && !mergeMode && (
        <div className="people-card-footer">
          {!editing ? (
            <button
              ref={addBtnRef}
              type="button"
              className="people-card-add-name-btn"
              data-testid={`people-card-add-name-${identity.id}`}
              aria-label={`Name this ${subjectNoun} (${photoLabel})`}
              onClick={() => {
                setDraftName('')
                setValidationMsg(null)
                setEditing(true)
              }}
            >
              <Plus size={14} aria-hidden="true" />
              <span>Add name</span>
            </button>
          ) : (
            <form
              className="people-card-inline-form"
              data-testid={`people-card-inline-form-${identity.id}`}
              onSubmit={(e) => void handleSave(e)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  handleCancel()
                }
              }}
            >
              <input
                ref={inputRef}
                type="text"
                value={draftName}
                maxLength={120}
                disabled={saving}
                aria-label={`Name for this ${subjectNoun}`}
                data-testid={`people-card-name-input-${identity.id}`}
                placeholder="Enter a name"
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
              <div className="people-card-inline-actions">
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  data-testid={`people-card-save-btn-${identity.id}`}
                  disabled={saving || !draftName.trim()}
                >
                  {saving ? 'Saving…' : 'Save'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid={`people-card-cancel-btn-${identity.id}`}
                  disabled={saving}
                  onClick={handleCancel}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </article>
  )
}
