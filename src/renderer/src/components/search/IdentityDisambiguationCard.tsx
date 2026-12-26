import { useState } from 'react'
import { User, PawPrint, X } from 'lucide-react'
import type {
  ResolvedSubjectSelection,
  SubjectDisambiguationGroup
} from '../../../../shared/validation/ipc-schemas'
import { PortraitCropImage } from '../people/PeopleMedia'

export interface IdentityDisambiguationCardProps {
  readonly groups: readonly SubjectDisambiguationGroup[]
  readonly onSelectResolved: (selections: ResolvedSubjectSelection[]) => void
  readonly onCancel?: () => void
  readonly initialSelections?: readonly ResolvedSubjectSelection[]
}

const EMPTY_SELECTIONS: readonly ResolvedSubjectSelection[] = []

function buildSelectionMap(
  selections: readonly ResolvedSubjectSelection[]
): Map<string, ResolvedSubjectSelection> {
  const map = new Map<string, ResolvedSubjectSelection>()
  for (const sel of selections) {
    map.set(sel.mentionId, sel)
  }
  return map
}

/**
 * Interactive portrait-backed identity picker shown when one or more names,
 * aliases, or relationships in a search match multiple people or pets.
 * Never combines ambiguous identities silently.
 */
export function IdentityDisambiguationCard({
  groups,
  onSelectResolved,
  onCancel,
  initialSelections = EMPTY_SELECTIONS
}: IdentityDisambiguationCardProps) {
  const resetKey = `${groups.map((g) => `${g.mentionId}:${g.term}:${g.role}`).join('|')}::${initialSelections.map((s) => `${s.mentionId}=${s.identityId}`).join('|')}`
  const [state, setState] = useState<{
    key: string
    map: Map<string, ResolvedSubjectSelection>
  }>(() => ({
    key: resetKey,
    map: buildSelectionMap(initialSelections)
  }))

  const pending = state.key === resetKey ? state.map : buildSelectionMap(initialSelections)

  if (groups.length === 0) return null

  const handlePick = (group: SubjectDisambiguationGroup, identityId: string) => {
    const selection: ResolvedSubjectSelection = {
      mentionId: group.mentionId,
      term: group.term,
      role: group.role,
      identityId
    }
    const next = new Map(pending)
    next.set(group.mentionId, selection)
    setState({ key: resetKey, map: next })

    // Submit immediately once every ambiguous mention has an explicit choice
    const allResolved = groups.every((g) => next.has(g.mentionId))
    if (allResolved || groups.length === 1) {
      onSelectResolved(Array.from(next.values()))
    }
  }

  return (
    <div
      className="search-clarification-card identity-disambiguation-card"
      role="region"
      aria-label="Choose which person or pet you mean"
      data-testid="identity-disambiguation-card"
    >
      <div className="identity-disambiguation-header">
        <p className="search-clarification-message">
          {groups.length === 1
            ? `More than one person or pet matches “${groups[0]!.term}”. Choose who you mean:`
            : 'More than one person or pet matches your search. Choose who you mean for each name:'}
        </p>
        {onCancel && (
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            data-testid="identity-disambiguation-cancel-btn"
            onClick={onCancel}
            aria-label="Cancel selection and edit search"
          >
            <X size={12} aria-hidden="true" />
            <span>Edit search</span>
          </button>
        )}
      </div>

      <div className="identity-disambiguation-groups">
        {groups.map((group) => {
          const pickedId = pending.get(group.mentionId)?.identityId ?? null
          return (
            <div
              key={group.mentionId}
              className="identity-disambiguation-group"
              data-testid={`disambiguation-group-${group.mentionId}`}
            >
              {groups.length > 1 && (
                <div className="identity-disambiguation-term">
                  {group.role === 'exclude' ? 'Without' : 'For'}{' '}
                  <strong>&ldquo;{group.term}&rdquo;</strong>
                  {pickedId ? ' — Selected' : ''}
                </div>
              )}
              <div
                className="identity-disambiguation-options"
                role="group"
                aria-label={`Matches for ${group.term}`}
              >
                {group.candidates.map((cand) => {
                  const isSelected = pickedId === cand.identityId
                  const FallbackIcon = cand.kind === 'pet' ? PawPrint : User
                  return (
                    <button
                      key={cand.identityId}
                      type="button"
                      className={`identity-disambiguation-option${isSelected ? ' is-selected' : ''}`}
                      data-testid={`disambiguate-identity-${cand.identityId}`}
                      aria-pressed={isSelected}
                      onClick={() => handlePick(group, cand.identityId)}
                    >
                      <span className="identity-disambiguation-avatar" aria-hidden="true">
                        {cand.preferredFileLocationId && cand.preferredBbox ? (
                          <PortraitCropImage
                            fileLocationId={cand.preferredFileLocationId}
                            bbox={cand.preferredBbox}
                            sizePx={64}
                            alt=""
                            fallbackLabel={cand.displayName.slice(0, 1) || '?'}
                            kind={cand.kind}
                          />
                        ) : (
                          <FallbackIcon size={20} aria-hidden="true" />
                        )}
                      </span>
                      <span className="identity-disambiguation-meta">
                        <strong className="identity-disambiguation-name">
                          {cand.displayName}
                        </strong>
                        {cand.distinguishingHint && (
                          <span className="identity-disambiguation-hint">
                            {cand.distinguishingHint}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
