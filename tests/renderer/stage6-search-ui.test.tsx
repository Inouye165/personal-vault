// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { IdentityDisambiguationCard } from '../../src/renderer/src/components/search/IdentityDisambiguationCard'
import { SearchFilterChips } from '../../src/renderer/src/components/search/SearchFilterChips'
import { PhotosSearchBar } from '../../src/renderer/src/components/PhotosSearchBar'
import type {
  InterpretedSearchFilters,
  SubjectDisambiguationGroup
} from '../../src/shared/validation/ipc-schemas'

describe('Stage 6 UI — Interactive Disambiguation, Removable Chips & Visual Fallback', () => {
  it('renders single-name disambiguation options with hints and selects immediately', () => {
    const onSelectResolved = vi.fn()
    const onCancel = vi.fn()
    const groups: SubjectDisambiguationGroup[] = [
      {
        mentionId: 'm0',
        term: 'Alex',
        role: 'include',
        candidates: [
          {
            identityId: 'alex-1',
            displayName: 'Alex',
            kind: 'person',
            species: 'human',
            photoCount: 12,
            matchedVia: 'name',
            matchedLabel: 'Alex',
            preferredFileLocationId: null,
            preferredBbox: null,
            earliestCaptureDate: '2020-01-01',
            latestCaptureDate: '2025-10-01',
            distinguishingHint: 'Person · 12 photos · 2020–2025'
          },
          {
            identityId: 'alex-2',
            displayName: 'Alex',
            kind: 'pet',
            species: 'dog',
            photoCount: 4,
            matchedVia: 'name',
            matchedLabel: 'Alex',
            preferredFileLocationId: null,
            preferredBbox: null,
            earliestCaptureDate: '2024-02-01',
            latestCaptureDate: '2025-05-01',
            distinguishingHint: 'Dog · 4 photos · 2024–2025'
          }
        ]
      }
    ]

    render(
      <IdentityDisambiguationCard
        groups={groups}
        onSelectResolved={onSelectResolved}
        onCancel={onCancel}
      />
    )

    expect(screen.getByTestId('identity-disambiguation-card')).toBeTruthy()
    expect(screen.getByText(/Person · 12 photos · 2020–2025/)).toBeTruthy()
    expect(screen.getByText(/Dog · 4 photos · 2024–2025/)).toBeTruthy()

    fireEvent.click(screen.getByTestId('disambiguate-identity-alex-2'))
    expect(onSelectResolved).toHaveBeenCalledWith([
      { mentionId: 'm0', term: 'Alex', role: 'include', identityId: 'alex-2' }
    ])

    fireEvent.click(screen.getByTestId('identity-disambiguation-cancel-btn'))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('requires choosing an identity for every ambiguous name when two names are ambiguous', () => {
    const onSelectResolved = vi.fn()
    const groups: SubjectDisambiguationGroup[] = [
      {
        mentionId: 'm0',
        term: 'Alex',
        role: 'include',
        candidates: [
          {
            identityId: 'a1',
            displayName: 'Alex',
            kind: 'person',
            species: 'human',
            photoCount: 2,
            matchedVia: 'name',
            matchedLabel: 'Alex',
            preferredFileLocationId: null,
            preferredBbox: null,
            earliestCaptureDate: null,
            latestCaptureDate: null,
            distinguishingHint: 'Person · 2 photos'
          },
          {
            identityId: 'a2',
            displayName: 'Alex',
            kind: 'person',
            species: 'human',
            photoCount: 5,
            matchedVia: 'name',
            matchedLabel: 'Alex',
            preferredFileLocationId: null,
            preferredBbox: null,
            earliestCaptureDate: null,
            latestCaptureDate: null,
            distinguishingHint: 'Person · 5 photos'
          }
        ]
      },
      {
        mentionId: 'm1',
        term: 'Sam',
        role: 'include',
        candidates: [
          {
            identityId: 's1',
            displayName: 'Sam',
            kind: 'pet',
            species: 'dog',
            photoCount: 3,
            matchedVia: 'name',
            matchedLabel: 'Sam',
            preferredFileLocationId: null,
            preferredBbox: null,
            earliestCaptureDate: null,
            latestCaptureDate: null,
            distinguishingHint: 'Dog · 3 photos'
          },
          {
            identityId: 's2',
            displayName: 'Sam',
            kind: 'pet',
            species: 'cat',
            photoCount: 1,
            matchedVia: 'name',
            matchedLabel: 'Sam',
            preferredFileLocationId: null,
            preferredBbox: null,
            earliestCaptureDate: null,
            latestCaptureDate: null,
            distinguishingHint: 'Cat · 1 photo'
          }
        ]
      }
    ]

    render(<IdentityDisambiguationCard groups={groups} onSelectResolved={onSelectResolved} />)

    fireEvent.click(screen.getByTestId('disambiguate-identity-a2'))
    expect(onSelectResolved).not.toHaveBeenCalled()
    expect(screen.getByTestId('disambiguate-identity-a2').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByTestId('disambiguate-identity-s1'))
    expect(onSelectResolved).toHaveBeenCalledWith([
      { mentionId: 'm0', term: 'Alex', role: 'include', identityId: 'a2' },
      { mentionId: 'm1', term: 'Sam', role: 'include', identityId: 's1' }
    ])
  })

  it('renders removable filter chips for every Stage 6 condition and supports Clear all', () => {
    const onRemoveField = vi.fn()
    const onRemoveSubject = vi.fn()
    const onClearAll = vi.fn()

    const filters: InterpretedSearchFilters = {
      subjects: [
        {
          identityId: 'dobby',
          displayName: 'Dobby',
          kind: 'pet',
          species: 'dog',
          matchedTerm: 'Dobby',
          matchedVia: 'name',
          role: 'include'
        },
        {
          identityId: 'molly',
          displayName: 'Molly',
          kind: 'pet',
          species: 'dog',
          matchedTerm: 'Molly',
          matchedVia: 'name',
          role: 'include'
        }
      ],
      together: true,
      age: {
        label: '6 months–1 year',
        from: '2024-07-15',
        until: '2025-01-15',
        subjectId: 'dobby',
        kind: 'range'
      },
      excludeOtherDogs: true,
      sortOrder: 'asc',
      place: {
        label: 'Hawaii',
        normalizedLabel: 'hawaii',
        source: 'offline_gazetteer'
      },
      date: {
        mode: 'year',
        label: '2024',
        captureDateFrom: '2024-01-01',
        captureDateTo: '2024-12-31'
      },
      camera: null,
      visualTerms: 'beach',
      visualFallback: {
        reason: 'model_unavailable',
        unevaluatedTerms: 'beach',
        indexedCount: 0,
        totalCandidateCount: 3
      }
    }

    render(
      <SearchFilterChips
        filters={filters}
        onRemoveField={onRemoveField}
        onRemoveSubject={onRemoveSubject}
        onClearAll={onClearAll}
      />
    )

    expect(screen.getByTestId('filter-chip-subject-dobby')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-subject-molly')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-together')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-age')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-no-other-dogs')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-sort')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-place')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-date')).toBeTruthy()
    expect(screen.getByTestId('filter-chip-visual').textContent).toContain('Not checked')

    fireEvent.click(screen.getByLabelText('Remove Dobby filter'))
    expect(onRemoveSubject).toHaveBeenCalledWith('dobby', 'include')

    fireEvent.click(screen.getByLabelText('Remove no other dogs filter'))
    expect(onRemoveField).toHaveBeenCalledWith('excludeOtherDogs')

    fireEvent.click(screen.getByLabelText('Remove sort order'))
    expect(onRemoveField).toHaveBeenCalledWith('sortOrder')

    fireEvent.click(screen.getByTestId('filter-chips-clear-all-btn'))
    expect(onClearAll).toHaveBeenCalledTimes(1)
  })

  it('shows honest visualFallback notice in PhotosSearchBar without hiding available results', () => {
    const onEnablePhotoSearch = vi.fn()
    render(
      <PhotosSearchBar
        query="Dobby at the beach"
        isSearching={false}
        modelStatus="unprovisioned"
        searchMode="metadata_only"
        interpretedFilters={{
          subjects: [
            {
              identityId: 'dobby',
              displayName: 'Dobby',
              kind: 'pet',
              species: 'dog',
              matchedTerm: 'Dobby',
              matchedVia: 'name',
              role: 'include'
            }
          ],
          place: null,
          date: null,
          camera: null,
          visualTerms: 'beach',
          visualFallback: {
            reason: 'model_unavailable',
            unevaluatedTerms: 'beach',
            indexedCount: 0,
            totalCandidateCount: 5
          }
        }}
        visualModelRequired={true}
        filteredCandidateCount={5}
        onSearch={vi.fn()}
        onClear={vi.fn()}
        onEnablePhotoSearch={onEnablePhotoSearch}
      />
    )

    const notice = screen.getByTestId('visual-fallback-notice')
    expect(notice.textContent).toContain('could not be checked yet')
    expect(notice.textContent).toContain('beach')
    expect(screen.queryByTestId('visual-model-required-notice')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /turn on description search/i }))
    expect(onEnablePhotoSearch).toHaveBeenCalledTimes(1)
  })
})
