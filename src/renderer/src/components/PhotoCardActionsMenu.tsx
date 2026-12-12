import { Info, MoreHorizontal, Search } from 'lucide-react'
import { useEffect, useRef, useState, type ReactElement } from 'react'

export interface PhotoCardActionsMenuProps {
  readonly fileName: string
  readonly isVideo: boolean
  readonly isDetailsSelected: boolean
  readonly onFindSimilar?: () => void
  readonly onOpenDetails: (trigger?: HTMLButtonElement | null) => void
  readonly detailsTestId: string
  readonly menuTestId: string
  readonly findSimilarTestId?: string
}

/**
 * Renders the compact photo-card Details action alongside an accessible "..." menu
 * containing "Find similar" (for non-video photos) and "Details".
 */
export function PhotoCardActionsMenu({
  fileName,
  isVideo,
  isDetailsSelected,
  onFindSimilar,
  onOpenDetails,
  detailsTestId,
  menuTestId,
  findSimilarTestId
}: PhotoCardActionsMenuProps): ReactElement {
  const [open, setOpen] = useState(false)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const menuBtnRef = useRef<HTMLButtonElement>(null)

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
        menuBtnRef.current?.focus()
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
    <div ref={wrapperRef} className="photo-card-actions-group">
      <div className="photo-card-menu-wrapper">
        <button
          ref={menuBtnRef}
          type="button"
          className="btn btn-secondary btn-xs photo-card-menu-btn"
          data-testid={menuTestId}
          aria-label={`More actions for ${fileName}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <MoreHorizontal size={14} aria-hidden="true" />
        </button>

        {open && (
          <div
            className="photo-card-menu-popover"
            role="menu"
            aria-label={`Actions for ${fileName}`}
          >
            {!isVideo && onFindSimilar && (
              <button
                type="button"
                role="menuitem"
                className="photo-card-menu-item"
                data-testid={findSimilarTestId}
                onClick={() => {
                  setOpen(false)
                  onFindSimilar()
                }}
              >
                <Search size={14} aria-hidden="true" />
                <span>Find similar</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="photo-card-menu-item"
              onClick={() => {
                setOpen(false)
                onOpenDetails(menuBtnRef.current)
              }}
            >
              <Info size={14} aria-hidden="true" />
              <span>Details</span>
            </button>
          </div>
        )}
      </div>

      <button
        type="button"
        id={detailsTestId}
        data-testid={detailsTestId}
        className="btn btn-secondary btn-xs photo-card-details-btn"
        aria-label={`Details for ${fileName}`}
        aria-pressed={isDetailsSelected}
        onClick={(e) => onOpenDetails(e.currentTarget)}
      >
        Details
      </button>
    </div>
  )
}
