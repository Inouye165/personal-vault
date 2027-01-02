import { useEffect, useRef, useState, type ReactElement } from 'react'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import type { IdentitySummaryDto } from '../../../../shared/validation/people-ipc-schemas'
import { PortraitCropImage } from './PeopleMedia'
import { formatSpeciesLabel, getSubjectNoun } from './people-utils'

export interface DuplicateNameDialogProps {
  readonly proposedName: string
  readonly sourceIdentity: IdentitySummaryDto
  readonly existingIdentity: IdentitySummaryDto
  readonly combineLabel?: string
  readonly keepSeparateLabel?: string
  readonly sourceHeading?: string
  readonly onCombine: () => Promise<void>
  readonly onKeepSeparate: () => Promise<void>
  readonly onCancel: () => void
}

export function DuplicateNameDialog({
  proposedName,
  sourceIdentity,
  existingIdentity,
  combineLabel = 'Yes, combine these photos',
  keepSeparateLabel = 'No, keep them separate',
  sourceHeading = 'This group',
  onCombine,
  onKeepSeparate,
  onCancel
}: DuplicateNameDialogProps): ReactElement {
  const [busy, setBusy] = useState(false)
  const inFlightRef = useRef(false)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const combineBtnRef = useRef<HTMLButtonElement | null>(null)
  const noun = getSubjectNoun(existingIdentity.kind, existingIdentity.species)
  const isCrossKind = existingIdentity.kind !== sourceIdentity.kind

  useFocusTrap({
    isOpen: true,
    isModal: true,
    isActive: true,
    containerRef: cardRef,
    onClose: () => {
      if (!busy) onCancel()
    }
  })

  useEffect(() => {
    combineBtnRef.current?.focus()
  }, [])

  return (
    <div
      className="people-modal-backdrop"
      role="presentation"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <div
        ref={cardRef}
        className="people-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="people-dup-dialog-title"
        data-testid="people-duplicate-name-dialog"
        tabIndex={-1}
      >
        <h3 id="people-dup-dialog-title">
          You already have a profile named &ldquo;{proposedName}&rdquo;.
        </h3>
        <p className="sub-text">
          {isCrossKind
            ? `One is listed as ${formatSpeciesLabel(existingIdentity.kind, existingIdentity.species)} and the other as ${formatSpeciesLabel(sourceIdentity.kind, sourceIdentity.species)}. Are these the same person or pet? Combining merges their photos into ${existingIdentity.displayName ?? proposedName} (${formatSpeciesLabel(existingIdentity.kind, existingIdentity.species)}) and you can undo this right away.`
            : `Is this the same ${noun}? Combining merges their photos into one profile (you can undo this right away if needed).`}
        </p>

        <div className="people-dup-comparison">
          <div className="people-dup-preview">
            <div className="people-dup-thumb">
              <PortraitCropImage
                fileLocationId={existingIdentity.preferredFileLocationId}
                bbox={existingIdentity.preferredBbox}
                alt={existingIdentity.displayName ?? proposedName}
                fallbackLabel={proposedName}
                kind={existingIdentity.kind}
                sizePx={140}
              />
            </div>
            <div>
              <strong>Existing: {existingIdentity.displayName ?? proposedName}</strong>
              <span className="sub-text">
                {formatSpeciesLabel(existingIdentity.kind, existingIdentity.species)} ·{' '}
                {existingIdentity.photoCount}{' '}
                {existingIdentity.photoCount === 1 ? 'photo' : 'photos'}
              </span>
            </div>
          </div>

          <div className="people-dup-preview">
            <div className="people-dup-thumb">
              <PortraitCropImage
                fileLocationId={sourceIdentity.preferredFileLocationId}
                bbox={sourceIdentity.preferredBbox}
                alt={sourceIdentity.displayName ?? 'Selected group'}
                fallbackLabel={sourceIdentity.displayName ?? '?'}
                kind={sourceIdentity.kind}
                sizePx={140}
              />
            </div>
            <div>
              <strong>{sourceHeading}</strong>
              <span className="sub-text">
                {formatSpeciesLabel(sourceIdentity.kind, sourceIdentity.species)} ·{' '}
                {sourceIdentity.photoCount} {sourceIdentity.photoCount === 1 ? 'photo' : 'photos'}
              </span>
            </div>
          </div>
        </div>

        <div className="people-modal-actions">
          <button
            ref={combineBtnRef}
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="people-dup-combine-btn"
            disabled={busy}
            onClick={() => {
              if (inFlightRef.current || busy) return
              inFlightRef.current = true
              setBusy(true)
              void onCombine().finally(() => {
                inFlightRef.current = false
                setBusy(false)
              })
            }}
          >
            {combineLabel}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="people-dup-separate-btn"
            disabled={busy}
            onClick={() => {
              if (inFlightRef.current || busy) return
              inFlightRef.current = true
              setBusy(true)
              void onKeepSeparate().finally(() => {
                inFlightRef.current = false
                setBusy(false)
              })
            }}
          >
            {keepSeparateLabel}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="people-dup-cancel-btn"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
