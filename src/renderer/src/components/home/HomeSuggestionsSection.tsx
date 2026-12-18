import type { ReactElement } from 'react'
import { AlertTriangle, Sparkles, X } from 'lucide-react'
import type { HomeSuggestionDto } from '../../../../shared/validation/home-ipc-schemas'

export interface HomeSuggestionsSectionProps {
  readonly suggestions: readonly HomeSuggestionDto[]
  readonly dismissedSuggestionIds: readonly string[]
  readonly onAction: (suggestion: HomeSuggestionDto) => void
  readonly onDismiss: (suggestionId: string) => void
}

export function HomeSuggestionsSection({
  suggestions,
  dismissedSuggestionIds,
  onAction,
  onDismiss
}: HomeSuggestionsSectionProps): ReactElement | null {
  const visible = suggestions.filter(
    (s) => s.critical || !s.dismissible || !dismissedSuggestionIds.includes(s.id)
  )

  if (visible.length === 0) return null

  return (
    <section
      className="home-section home-section--compact"
      aria-labelledby="home-suggestions-heading"
      data-testid="home-suggestions-section"
    >
      <div className="home-section-header">
        <h2 className="home-section-heading home-section-heading--sm" id="home-suggestions-heading">
          Suggestions
        </h2>
      </div>

      <div className="home-suggestions-list">
        {visible.map((s) => (
          <div
            key={s.id}
            className={`home-suggestion-row${s.critical ? ' is-critical' : ''}`}
            data-testid={`home-suggestion-${s.id}`}
          >
            <div className="home-suggestion-icon" aria-hidden="true">
              {s.critical ? <AlertTriangle size={16} /> : <Sparkles size={16} />}
            </div>
            <div className="home-suggestion-body">
              <strong>{s.title}</strong>
              <p>{s.description}</p>
            </div>
            <div className="home-suggestion-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid={`home-suggestion-action-${s.id}`}
                onClick={() => onAction(s)}
              >
                {s.actionLabel}
              </button>
              {!s.critical && s.dismissible && (
                <button
                  type="button"
                  className="home-suggestion-dismiss-btn"
                  data-testid={`home-suggestion-dismiss-${s.id}`}
                  aria-label={`Dismiss ${s.title}`}
                  onClick={() => onDismiss(s.id)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
