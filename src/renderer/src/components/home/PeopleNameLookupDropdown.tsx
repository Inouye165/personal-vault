import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Users } from 'lucide-react'
import type { PeopleLookupMatchDto } from '../../../../shared/validation/people-ipc-schemas'
import { PortraitCropImage } from '../people/PeopleMedia'

export interface PeopleNameLookupDropdownProps {
  readonly query: string
  readonly isOpen: boolean
  readonly onSelectIdentity: (identityId: string) => void
  readonly onClose?: () => void
  readonly testId?: string
}

export function PeopleNameLookupDropdown({
  query,
  isOpen,
  onSelectIdentity,
  onClose,
  testId = 'people-lookup-dropdown'
}: PeopleNameLookupDropdownProps): ReactElement | null {
  const [loaded, setLoaded] = useState<{
    readonly query: string
    readonly items: readonly PeopleLookupMatchDto[]
  } | null>(null)
  const reqIdRef = useRef(0)

  const trimmed = query.trim()

  useEffect(() => {
    if (!isOpen || !trimmed || typeof window.api?.lookupNamedIdentities !== 'function') {
      return
    }
    const reqId = ++reqIdRef.current
    const timer = setTimeout(() => {
      void window.api
        .lookupNamedIdentities({ query: trimmed, limit: 6 })
        .then((res) => {
          if (reqId === reqIdRef.current) {
            setLoaded({ query: trimmed, items: res.items })
          }
        })
        .catch(() => {
          if (reqId === reqIdRef.current) {
            setLoaded({ query: trimmed, items: [] })
          }
        })
    }, 120)
    return () => {
      clearTimeout(timer)
    }
  }, [trimmed, isOpen])

  const matches = !isOpen || !trimmed || loaded?.query !== trimmed ? [] : loaded.items

  if (matches.length === 0) return null

  return (
    <div
      className="people-lookup-dropdown"
      data-testid={testId}
      role="listbox"
      aria-label="Matching people and pets"
    >
      <div className="people-lookup-header">
        <Users size={13} aria-hidden="true" />
        <span>People &amp; Pets</span>
      </div>
      <ul className="people-lookup-list">
        {matches.map((person) => {
          const label = person.displayName || 'Named profile'
          const countLabel = `${person.photoCount} ${person.photoCount === 1 ? 'photo' : 'photos'}`
          const metaParts = [
            person.kind === 'pet' ? person.species : 'person',
            countLabel,
            person.matchedAlias ? `aka ${person.matchedAlias}` : null
          ].filter(Boolean)

          return (
            <li key={person.id} role="option" aria-selected="false">
              <button
                type="button"
                className="people-lookup-option"
                data-testid={`people-lookup-option-${person.id}`}
                onClick={() => {
                  onSelectIdentity(person.id)
                  onClose?.()
                }}
              >
                <span className="people-lookup-avatar">
                  <PortraitCropImage
                    fileLocationId={person.preferredFileLocationId}
                    bbox={person.preferredBbox}
                    alt={label}
                    fallbackLabel={label}
                    kind={person.kind}
                    sizePx={72}
                  />
                </span>
                <span className="people-lookup-text">
                  <strong>{label}</strong>
                  <small>{metaParts.join(' · ')}</small>
                </span>
                <span className="people-lookup-action">Open</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
