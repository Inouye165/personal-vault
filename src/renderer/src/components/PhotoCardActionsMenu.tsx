import { Info, MoreHorizontal, Search } from 'lucide-react'
import { useCallback, useRef, useState, type ReactElement } from 'react'
import { PortalMenuPopover } from './PortalMenuPopover'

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

  const handleClose = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) {
      menuBtnRef.current?.focus()
    }
  }, [])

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

        <PortalMenuPopover
          open={open}
          triggerRef={menuBtnRef}
          wrapperRef={wrapperRef}
          onClose={handleClose}
          className="photo-card-menu-popover"
          ariaLabel={`Actions for ${fileName}`}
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
        </PortalMenuPopover>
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
