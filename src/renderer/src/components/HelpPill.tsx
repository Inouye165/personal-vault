import { useEffect, useId, useRef, useState } from 'react'

export interface HelpPillProps {
  readonly term: string
  readonly explanation: string
}

/**
 * Accessible "?" help pill that opens a concise inline explanation next to an
 * unfamiliar term on click, tap, or keyboard activation, closes on Escape or
 * outside click, and returns focus to the trigger button when dismissed.
 */
export function HelpPill({ term, explanation }: HelpPillProps) {
  const [isOpen, setIsOpen] = useState(false)
  const wrapperRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popoverId = useId()

  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setIsOpen(false)
        buttonRef.current?.focus()
      }
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('mousedown', handlePointerDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('mousedown', handlePointerDown)
    }
  }, [isOpen])

  return (
    <span className="help-pill-wrap" ref={wrapperRef}>
      <button
        ref={buttonRef}
        type="button"
        className="help-pill-btn"
        aria-label={`Learn about ${term}`}
        aria-expanded={isOpen}
        aria-controls={popoverId}
        onClick={() => setIsOpen((prev) => !prev)}
      >
        ?
      </button>
      {isOpen && (
        <span
          id={popoverId}
          role="region"
          aria-label={`${term} explanation`}
          className="help-pill-popover"
        >
          <span className="help-pill-popover-text">{explanation}</span>
          <button
            type="button"
            className="help-pill-close"
            aria-label={`Close ${term} explanation`}
            onClick={() => {
              setIsOpen(false)
              buttonRef.current?.focus()
            }}
          >
            Got it
          </button>
        </span>
      )}
    </span>
  )
}
