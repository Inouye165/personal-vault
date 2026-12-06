import { FolderOpen, Image, Images } from 'lucide-react'
import { useEffect, useRef, useState, type ReactElement } from 'react'

export interface SearchByPhotoButtonProps {
  readonly disabled?: boolean
  readonly onPickFromComputer: () => void
  readonly onPickFromLibrary: () => void
  readonly testId?: string
}

/**
 * Compact image-icon control inside the search bar offering "Search with a photo"
 * from the user's computer (read-only) or from their library.
 */
export function SearchByPhotoButton({
  disabled = false,
  onPickFromComputer,
  onPickFromLibrary,
  testId = 'search-with-photo-btn'
}: SearchByPhotoButtonProps): ReactElement {
  const [open, setOpen] = useState(false)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  return (
    <div ref={wrapperRef} className="search-by-photo-wrapper">
      <button
        ref={triggerRef}
        type="button"
        className="search-with-photo-btn"
        data-testid={testId}
        aria-label="Search with a photo"
        title="Search with a photo"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Image size={16} aria-hidden="true" />
      </button>

      {open && (
        <div
          className="search-by-photo-popover"
          role="menu"
          aria-label="Search with a photo options"
          data-testid="search-with-photo-menu"
        >
          <button
            type="button"
            role="menuitem"
            className="search-by-photo-menu-item"
            data-testid="search-with-photo-computer-btn"
            onClick={() => {
              setOpen(false)
              onPickFromComputer()
            }}
          >
            <FolderOpen size={15} aria-hidden="true" />
            <span>Choose a photo from this computer</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="search-by-photo-menu-item"
            data-testid="search-with-photo-library-btn"
            onClick={() => {
              setOpen(false)
              onPickFromLibrary()
            }}
          >
            <Images size={15} aria-hidden="true" />
            <span>Pick a photo from your library</span>
          </button>
        </div>
      )}
    </div>
  )
}
