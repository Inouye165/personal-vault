import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'

export interface PortalMenuPopoverProps {
  readonly open: boolean
  readonly triggerRef: RefObject<HTMLElement | null>
  readonly wrapperRef?: RefObject<HTMLElement | null>
  readonly onClose: (restoreFocus?: boolean) => void
  readonly className: string
  readonly ariaLabel: string
  readonly dataTestId?: string
  readonly id?: string
  readonly gapPx?: number
  readonly marginPx?: number
  readonly autoFocusFirstItem?: boolean
  readonly children: ReactNode
}

function getMenuItems(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return []
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])'
    )
  )
}

/**
 * Renders an accessible dropdown menu in a document.body portal using fixed,
 * viewport-clamped positioning so overflow:hidden cards and scroll containers
 * can never clip its options. Flips above the trigger near bottom viewport edges.
 */
export function PortalMenuPopover({
  open,
  triggerRef,
  wrapperRef,
  onClose,
  className,
  ariaLabel,
  dataTestId,
  id,
  gapPx = 4,
  marginPx = 8,
  autoFocusFirstItem = true,
  children
}: PortalMenuPopoverProps): ReactElement | null {
  const popoverRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ top: number; left: number; ready: boolean }>({
    top: -9999,
    left: -9999,
    ready: false
  })

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    const popover = popoverRef.current
    if (!trigger || !popover) return

    const triggerRect = trigger.getBoundingClientRect()
    const viewportW = window.innerWidth || 1024
    const viewportH = window.innerHeight || 768

    // Close cleanly if the trigger has scrolled outside the visible viewport
    if (
      triggerRect.bottom < 0 ||
      triggerRect.top > viewportH ||
      triggerRect.right < 0 ||
      triggerRect.left > viewportW
    ) {
      onClose(false)
      return
    }

    const menuRect = popover.getBoundingClientRect()
    const menuW = menuRect.width || popover.offsetWidth || 210
    const menuH = menuRect.height || popover.offsetHeight || 88

    const spaceBelow = viewportH - triggerRect.bottom - gapPx - marginPx
    const spaceAbove = triggerRect.top - gapPx - marginPx

    let top: number
    if (spaceBelow >= menuH) {
      top = triggerRect.bottom + gapPx
    } else if (spaceAbove >= menuH || spaceAbove > spaceBelow) {
      top = triggerRect.top - gapPx - menuH
    } else {
      top = triggerRect.bottom + gapPx
    }
    top = Math.max(marginPx, Math.min(top, Math.max(marginPx, viewportH - menuH - marginPx)))

    let left = triggerRect.right - menuW
    left = Math.max(marginPx, Math.min(left, Math.max(marginPx, viewportW - menuW - marginPx)))

    setPosition({ top: Math.round(top), left: Math.round(left), ready: true })
  }, [gapPx, marginPx, onClose, triggerRef])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    if (autoFocusFirstItem) {
      const items = getMenuItems(popoverRef.current)
      items[0]?.focus({ preventScroll: true })
    }
  }, [open, updatePosition, autoFocusFirstItem])

  useEffect(() => {
    if (!open) return

    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (wrapperRef?.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) return
      onClose(false)
    }

    const handleGlobalKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose(true)
      }
    }

    const handleReposition = (): void => {
      updatePosition()
    }

    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleGlobalKeyDown)
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleGlobalKeyDown)
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [open, onClose, triggerRef, wrapperRef, updatePosition])

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = getMenuItems(popoverRef.current)
    if (items.length === 0) return

    const currentIndex = items.findIndex((item) => item === document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0
      items[next]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const prev =
        currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1
      items[prev]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    } else if (event.key === 'Tab') {
      onClose(false)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      onClose(true)
    }
  }

  if (!open || typeof document === 'undefined') {
    return null
  }

  return createPortal(
    <div
      ref={popoverRef}
      id={id}
      className={className}
      role="menu"
      aria-label={ariaLabel}
      data-testid={dataTestId}
      onKeyDown={handleMenuKeyDown}
      style={{
        position: 'fixed',
        top: `${position.top}px`,
        left: `${position.left}px`,
        zIndex: 1200,
        visibility: position.ready ? 'visible' : 'hidden'
      }}
    >
      {children}
    </div>,
    document.body
  )
}
