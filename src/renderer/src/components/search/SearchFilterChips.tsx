import { useState } from 'react'
import {
  ArrowUpDown,
  Calendar,
  Camera,
  MapPin,
  PawPrint,
  Sparkles,
  User,
  Users,
  X
} from 'lucide-react'
import type { InterpretedSearchFilters } from '../../../../shared/validation/ipc-schemas'

export type RemovableInterpretedFilterField =
  | 'place'
  | 'date'
  | 'camera'
  | 'visualTerms'
  | 'age'
  | 'excludeOtherDogs'
  | 'excludeOtherSubjects'
  | 'sortOrder'
  | 'together'

export interface SearchFilterChipsProps {
  readonly filters: InterpretedSearchFilters
  readonly onRemoveField?: (field: RemovableInterpretedFilterField) => void
  readonly onRemoveSubject?: (identityId: string, role: 'include' | 'exclude') => void
  readonly onUpdateFilters?: (next: InterpretedSearchFilters) => void
  readonly onClearAll?: () => void
  readonly testIdPrefix?: string
}

export function hasAnyVisibleInterpretedChip(
  filters: InterpretedSearchFilters | null | undefined
): boolean {
  if (!filters) return false
  return Boolean(
    (filters.subjects && filters.subjects.length > 0) ||
    (filters.excludedSubjects && filters.excludedSubjects.length > 0) ||
    filters.together ||
    filters.age ||
    filters.excludeOtherDogs ||
    filters.excludeOtherSubjects ||
    filters.place ||
    filters.date ||
    filters.camera ||
    filters.sortOrder ||
    filters.visualTerms
  )
}

/**
 * Displays every interpreted search condition as an accessible, removable chip
 * so users always see the exact search being executed and can refine one piece
 * without starting over.
 */
export function SearchFilterChips({
  filters,
  onRemoveField,
  onRemoveSubject,
  onUpdateFilters,
  onClearAll,
  testIdPrefix = 'filter-chip'
}: SearchFilterChipsProps) {
  const [editingDateChip, setEditingDateChip] = useState(false)
  const [dateFromDraft, setDateFromDraft] = useState('')
  const [dateToDraft, setDateToDraft] = useState('')
  const [editingVisualChip, setEditingVisualChip] = useState(false)
  const [visualTermsDraft, setVisualTermsDraft] = useState('')

  if (!hasAnyVisibleInterpretedChip(filters)) return null

  const chipCount =
    (filters.subjects?.length ?? 0) +
    (filters.excludedSubjects?.length ?? 0) +
    (filters.together ? 1 : 0) +
    (filters.age ? 1 : 0) +
    (filters.excludeOtherDogs ? 1 : 0) +
    (filters.excludeOtherSubjects ? 1 : 0) +
    (filters.place ? 1 : 0) +
    (filters.date ? 1 : 0) +
    (filters.camera ? 1 : 0) +
    (filters.sortOrder ? 1 : 0) +
    (filters.visualTerms ? 1 : 0)

  return (
    <div
      className="interpreted-filters-bar"
      role="region"
      aria-label="Interpreted search filters"
      data-testid="interpreted-filters-bar"
    >
      {filters.subjects?.map((subj) => {
        const Icon = subj.kind === 'pet' ? PawPrint : User
        return (
          <div
            key={`inc-${subj.identityId}`}
            className="interpreted-filter-chip interpreted-filter-chip--subject"
            data-testid={`${testIdPrefix}-subject-${subj.identityId}`}
          >
            <Icon size={12} aria-hidden="true" />
            <span>
              <strong>{subj.displayName}</strong>
            </span>
            {onRemoveSubject && (
              <button
                type="button"
                className="interpreted-chip-remove"
                aria-label={`Remove ${subj.displayName} filter`}
                onClick={() => onRemoveSubject(subj.identityId, 'include')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )
      })}

      {filters.together && (filters.subjects?.length ?? 0) >= 2 && (
        <div className="interpreted-filter-chip" data-testid={`${testIdPrefix}-together`}>
          <Users size={12} aria-hidden="true" />
          <span>Together</span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove together label"
              onClick={() => onRemoveField('together')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.excludedSubjects?.map((subj) => (
        <div
          key={`exc-${subj.identityId}`}
          className="interpreted-filter-chip interpreted-filter-chip--exclude"
          data-testid={`${testIdPrefix}-exclude-${subj.identityId}`}
        >
          <X size={12} aria-hidden="true" />
          <span>
            Without <strong>{subj.displayName}</strong>
          </span>
          {onRemoveSubject && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label={`Remove without ${subj.displayName} filter`}
              onClick={() => onRemoveSubject(subj.identityId, 'exclude')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      ))}

      {filters.age && (
        <div className="interpreted-filter-chip" data-testid={`${testIdPrefix}-age`}>
          <Calendar size={12} aria-hidden="true" />
          <span>
            <strong>{filters.age.label}</strong>
          </span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label={`Remove ${filters.age.label} age filter`}
              onClick={() => onRemoveField('age')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.excludeOtherDogs && (
        <div
          className="interpreted-filter-chip interpreted-filter-chip--exclude"
          data-testid={`${testIdPrefix}-no-other-dogs`}
        >
          <PawPrint size={12} aria-hidden="true" />
          <span>No other dogs</span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove no other dogs filter"
              onClick={() => onRemoveField('excludeOtherDogs')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.excludeOtherSubjects && (
        <div
          className="interpreted-filter-chip interpreted-filter-chip--exclude"
          data-testid={`${testIdPrefix}-solo`}
        >
          <User size={12} aria-hidden="true" />
          <span>No one else in photo</span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove solo filter"
              onClick={() => onRemoveField('excludeOtherSubjects')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.place && (
        <div className="interpreted-filter-chip" data-testid={`${testIdPrefix}-place`}>
          <MapPin size={12} aria-hidden="true" />
          <span>
            Place: <strong>{filters.place.label}</strong>
          </span>
          <span className="interpreted-chip-source">
            {filters.place.source === 'saved_place' ? 'Saved' : 'Offline area'}
          </span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove place filter"
              onClick={() => onRemoveField('place')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.date && (
        <div className="interpreted-filter-chip" data-testid={`${testIdPrefix}-date`}>
          <Calendar size={12} aria-hidden="true" />
          {editingDateChip && onUpdateFilters ? (
            <span className="interpreted-chip-editor">
              <input
                type="date"
                aria-label="Edit interpreted date from"
                value={dateFromDraft}
                onChange={(e) => setDateFromDraft(e.target.value)}
              />
              <span>to</span>
              <input
                type="date"
                aria-label="Edit interpreted date to"
                value={dateToDraft}
                onChange={(e) => setDateToDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={!dateFromDraft || !dateToDraft}
                onClick={() => {
                  const from = dateFromDraft <= dateToDraft ? dateFromDraft : dateToDraft
                  const to = dateFromDraft <= dateToDraft ? dateToDraft : dateFromDraft
                  onUpdateFilters({
                    ...filters,
                    date: {
                      mode: 'range',
                      label: `${from} to ${to}`,
                      captureDateFrom: from,
                      captureDateTo: to
                    }
                  })
                  setEditingDateChip(false)
                }}
              >
                Apply
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="interpreted-chip-edit-trigger"
              onClick={() => {
                setDateFromDraft(filters.date?.captureDateFrom ?? '2025-01-01')
                setDateToDraft(filters.date?.captureDateTo ?? '2025-12-31')
                setEditingDateChip(true)
              }}
              title="Edit date filter"
            >
              Date: <strong>{filters.date.label}</strong>
            </button>
          )}
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove date filter"
              onClick={() => onRemoveField('date')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.camera && (
        <div className="interpreted-filter-chip" data-testid={`${testIdPrefix}-camera`}>
          <Camera size={12} aria-hidden="true" />
          <span>
            Camera: <strong>{filters.camera.label}</strong>
          </span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove camera filter"
              onClick={() => onRemoveField('camera')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.sortOrder && (
        <div className="interpreted-filter-chip" data-testid={`${testIdPrefix}-sort`}>
          <ArrowUpDown size={12} aria-hidden="true" />
          <span>
            <strong>{filters.sortOrder === 'asc' ? 'Earliest first' : 'Latest first'}</strong>
          </span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove sort order"
              onClick={() => onRemoveField('sortOrder')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {filters.visualTerms && (
        <div
          className="interpreted-filter-chip interpreted-filter-chip--visual"
          data-testid={`${testIdPrefix}-visual`}
        >
          <Sparkles size={12} aria-hidden="true" />
          {editingVisualChip && onUpdateFilters ? (
            <span className="interpreted-chip-editor">
              <input
                type="text"
                aria-label="Edit visual search terms"
                value={visualTermsDraft}
                onChange={(e) => setVisualTermsDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={!visualTermsDraft.trim()}
                onClick={() => {
                  onUpdateFilters({
                    ...filters,
                    visualTerms: visualTermsDraft.trim()
                  })
                  setEditingVisualChip(false)
                }}
              >
                Apply
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="interpreted-chip-edit-trigger"
              onClick={() => {
                setVisualTermsDraft(filters.visualTerms ?? '')
                setEditingVisualChip(true)
              }}
              title="Edit visual description"
            >
              Visual: <strong>{filters.visualTerms}</strong>
            </button>
          )}
          <span className="interpreted-chip-source">
            {filters.visualFallback?.reason === 'model_unavailable' ||
            filters.visualFallback?.reason === 'not_indexed'
              ? 'Not checked'
              : 'Visual match'}
          </span>
          {onRemoveField && (
            <button
              type="button"
              className="interpreted-chip-remove"
              aria-label="Remove visual filter"
              onClick={() => onRemoveField('visualTerms')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {onClearAll && chipCount > 1 && (
        <button
          type="button"
          className="interpreted-filters-clear-all"
          data-testid="filter-chips-clear-all-btn"
          onClick={onClearAll}
        >
          Clear all
        </button>
      )}
    </div>
  )
}
