import type { ReactElement } from 'react'
import { ArrowRight, Pin, Sparkles, Users } from 'lucide-react'
import type { HomePeopleRowSummaryDto } from '../../../../shared/validation/home-ipc-schemas'
import { PortraitCropImage } from '../people/PeopleMedia'

export interface HomePeopleRowProps {
  readonly peopleRow: HomePeopleRowSummaryDto
  readonly onSelectIdentity: (identityId: string) => void
  readonly onSeeAllPeople: () => void
}

export function HomePeopleRow({
  peopleRow,
  onSelectIdentity,
  onSeeAllPeople
}: HomePeopleRowProps): ReactElement | null {
  const {
    namedIdentities,
    totalNamedCount,
    unnamedGroupCount,
    recognitionEnabled,
    recognitionModelReady
  } = peopleRow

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
          </div>
          <button
            type="button"
            className="home-text-link-btn"
            data-testid="home-people-see-all-btn"
            onClick={onSeeAllPeople}
          >
            <span>See all</span>
            <ArrowRight size={14} aria-hidden="true" />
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
                    sizePx={140}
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
                    {person.photoCount} {person.photoCount === 1 ? 'photo' : 'photos'}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </section>
    )
  }

  if (unnamedGroupCount > 0) {
    return (
      <section className="home-section home-people-invite" data-testid="home-people-row">
        <div className="home-quiet-invite">
          <div className="home-quiet-invite-icon" aria-hidden="true">
            <Users size={18} />
          </div>
          <div className="home-quiet-invite-text">
            <strong>We found people and pets in your photos.</strong>
            <span>Add names to jump straight to anyone&apos;s photos from Home and search.</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="home-add-names-btn"
            onClick={onSeeAllPeople}
          >
            Add names
          </button>
        </div>
      </section>
    )
  }

  if (!recognitionEnabled) {
    return (
      <section className="home-section home-people-invite" data-testid="home-people-row">
        <div className="home-quiet-invite home-quiet-invite--subtle">
          <div className="home-quiet-invite-icon" aria-hidden="true">
            <Sparkles size={16} />
          </div>
          <div className="home-quiet-invite-text">
            <span>
              {recognitionModelReady
                ? 'Want to browse by person or pet? Start local People & Pets recognition when you are ready.'
                : 'Optional: set up People & Pets to browse family members and pets locally on your computer.'}
            </span>
          </div>
          <button
            type="button"
            className="home-text-link-btn"
            data-testid="home-people-intro-btn"
            onClick={onSeeAllPeople}
          >
            <span>Open People &amp; Pets</span>
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
      </section>
    )
  }

  return null
}
