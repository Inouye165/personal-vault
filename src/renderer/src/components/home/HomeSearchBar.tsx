import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type RefObject
} from 'react'
import { FolderOpen, Search, X } from 'lucide-react'
import { SearchByPhotoButton } from '../SearchByPhotoButton'
import { PeopleNameLookupDropdown } from './PeopleNameLookupDropdown'

export interface HomeSearchBarProps {
  readonly searchQuery: string
  readonly onSearchChange: (q: string) => void
  readonly onSearchSubmit: (q: string) => void
  readonly onClearSearch: () => void
  readonly onSelectIdentity: (identityId: string) => void
  readonly onPickPhotoFromComputer: () => void
  readonly onOpenLibraryPhotoPicker: () => void
  readonly onBrowseAllFiles: () => void
  readonly searchInputRef?: RefObject<HTMLInputElement | null>
}

export function HomeSearchBar({
  searchQuery,
  onSearchChange,
  onSearchSubmit,
  onClearSearch,
  onSelectIdentity,
  onPickPhotoFromComputer,
  onOpenLibraryPhotoPicker,
  onBrowseAllFiles,
  searchInputRef: externalInputRef
}: HomeSearchBarProps): ReactElement {
  const [dropdownOpen, setDropdownOpen] = useState(true)
  const containerRef = useRef<HTMLDivElement>(null)
  const internalInputRef = useRef<HTMLInputElement>(null)
  const inputRef = externalInputRef ?? internalInputRef

  useEffect(() => {
    const handlePointerDown = (ev: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [])

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const trimmed = searchQuery.trim()
    if (!trimmed) return
    setDropdownOpen(false)
    onSearchSubmit(trimmed)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (dropdownOpen) {
        setDropdownOpen(false)
      } else if (searchQuery) {
        onClearSearch()
      }
    }
  }

  return (
    <div className="home-search-row" ref={containerRef}>
      <form className="home-search-form" role="search" onSubmit={handleSubmit}>
        <div className="home-search-box">
          <Search size={18} className="home-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            className="home-search-input"
            data-testid="home-search-input"
            placeholder="Search photos, people, pets and documents"
            aria-label="Search photos, people, pets and documents"
            value={searchQuery}
            maxLength={500}
            onFocus={() => setDropdownOpen(true)}
            onChange={(e) => {
              onSearchChange(e.target.value)
              setDropdownOpen(true)
            }}
            onKeyDown={handleKeyDown}
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              className="home-search-clear-btn"
              data-testid="home-search-clear-btn"
              aria-label="Clear search"
              onClick={() => {
                onClearSearch()
                inputRef.current?.focus()
              }}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
          <SearchByPhotoButton
            onPickFromComputer={onPickPhotoFromComputer}
            onPickFromLibrary={onOpenLibraryPhotoPicker}
            testId="home-search-with-photo-btn"
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm home-search-submit-btn"
            data-testid="home-search-submit-btn"
            disabled={!searchQuery.trim()}
          >
            Search
          </button>
        </div>

        <PeopleNameLookupDropdown
          query={searchQuery}
          isOpen={dropdownOpen}
          onSelectIdentity={onSelectIdentity}
          onClose={() => setDropdownOpen(false)}
        />
      </form>

      <button
        type="button"
        className="btn btn-secondary btn-sm home-browse-all-btn"
        data-testid="home-browse-all-files-btn"
        onClick={onBrowseAllFiles}
      >
        <FolderOpen size={15} aria-hidden="true" />
        <span>Browse all files</span>
      </button>
    </div>
  )
}
