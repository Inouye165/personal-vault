import type { ReactElement } from 'react'
import { ArrowRight, Loader2, Pin, Users } from 'lucide-react'
import type { HomePeopleRowSummaryDto } from '../../../../shared/validation/home-ipc-schemas'
import { formatCount } from '../../utils/feature-status'
import { PortraitCropImage } from '../people/PeopleMedia'

export interface HomePeopleRowProps {
  readonly peopleRow: HomePeopleRowSummaryDto
  readonly isRecognitionRunning?: boolean
  readonly onSelectIdentity: (identityId: string) => void
  readonly onSeeAllPeople: () => void
}

export function HomePeopleRow({
  peopleRow,
  isRecognitionRunning = false,
  onSelectIdentity,
  onSeeAllPeople
}: HomePeopleRowProps): ReactElement | null {
  const { namedIdentities, totalNamedCount, unnamedGroupCount, recognitionEnabled } = peopleRow

  if (namedIdentities.length > 0) {
    return (
      <section
        className="home-section"
        aria-labelledby="home-people-heading"
        data-testid="home-people-row"
      >
        <div className="home-section-header">
          <div className="home-section-title-group">
            <h2 className="home-section-heading" id="home-people-heading">
              People &amp; Pets
            </h2>
            {totalNamedCount > namedIdentities.length && (
              <span className="home-section-meta">{totalNamedCount} named</span>
            )}
            {isRecognitionRunning && (
              <span className="home-section-meta home-section-meta--inline">
                <Loader2 size={13} className="spin" aria-hidden="true" />
                <span>Finding more…</span>
              </span>
            )}
          </div>
          <button
            type="button"
            className="home-text-link-btn"
            data-testid="home-people-see-all-btn"
            onClick={onSeeAllPeople}
          >
            <span>See all</span>
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="home-people-strip" role="list">
          {namedIdentities.map((person) => {
            const name = person.displayName || 'Named profile'
            return (
              <button
                key={person.id}
                type="button"
                role="listitem"
                className="home-person-tile"
                data-testid={`home-person-card-${person.id}`}
                onClick={() => onSelectIdentity(person.id)}
              >
                <span className="home-person-avatar-frame">
                  <PortraitCropImage
                    fileLocationId={person.preferredFileLocationId}
                    bbox={person.preferredBbox}
                    alt={name}
                    fallbackLabel={name}
                    kind={person.kind}
                    sizePx={160}
                  />
                  {person.isPinned && (
                    <span className="home-person-pin-badge" title="Pinned to Home">
                      <Pin size={11} aria-hidden="true" />
                    </span>
                  )}
                </span>
                <span className="home-person-name">{name}</span>
                {person.photoCount > 0 && (
                  <span className="home-person-count">
                    {formatCount(person.photoCount, 'photo')}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </section>
    )
  }

  // When recognition is enabled and people/pets were found, offer one calm naming invitation
  if (recognitionEnabled && unnamedGroupCount > 0) {
    return (
      <section className="home-section home-people-invite" data-testid="home-people-row">
        <div className="home-quiet-invite">
          <div className="home-quiet-invite-icon" aria-hidden="true">
            <Users size={20} />
          </div>
          <div className="home-quiet-invite-text">
            <strong>Recognize anyone?</strong>
            <span>Give people and pets a name so you can find their photos.</span>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="home-add-names-btn"
            onClick={onSeeAllPeople}
          >
            Add names
          </button>
        </div>
      </section>
    )
  }

  // Subtle contextual progress while recognition runs for the first time
  if (isRecognitionRunning) {
    return (
      <section className="home-section home-people-invite" data-testid="home-people-row">
        <div className="home-quiet-invite home-quiet-invite--subtle" role="status">
          <Loader2 size={16} className="spin" aria-hidden="true" />
          <div className="home-quiet-invite-text">
            <span>Finding people and pets in your photos…</span>
          </div>
        </div>
      </section>
    )
  }

  // Respect skipped / disabled recognition: omit completely from Home
  return null
}
