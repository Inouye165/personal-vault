import { Activity, AlertCircle, Loader2 } from 'lucide-react'
import type { RefObject } from 'react'
import type { UnifiedActivityState } from '../hooks/useUnifiedActivity'

export interface ActivityIndicatorProps {
  readonly activity: UnifiedActivityState
  readonly buttonRef?: RefObject<HTMLButtonElement | null>
}

export function ActivityIndicator({ activity, buttonRef }: ActivityIndicatorProps) {
  const { activeCount, needsAttentionCount, isPanelOpen, togglePanel } = activity

  const isWorking = activeCount > 0
  const hasAttention = !isWorking && needsAttentionCount > 0

  const label = isWorking
    ? `Working · ${activeCount}`
    : hasAttention
      ? needsAttentionCount > 1
        ? `Needs attention · ${needsAttentionCount}`
        : 'Needs attention'
      : 'Activity'

  const ariaLabel = isWorking
    ? `Background activity: ${activeCount} working`
    : hasAttention
      ? `Background activity: ${needsAttentionCount} ${needsAttentionCount === 1 ? 'task needs' : 'tasks need'} attention`
      : 'Background activity: nothing running'

  return (
    <button
      ref={buttonRef}
      id="activity-indicator-btn"
      type="button"
      className={`activity-indicator-btn${isWorking ? ' is-working' : ''}${hasAttention ? ' is-attention' : ''}`}
      data-testid="activity-indicator-btn"
      aria-label={ariaLabel}
      aria-expanded={isPanelOpen}
      aria-controls="activity-panel"
      onClick={togglePanel}
    >
      {isWorking ? (
        <Loader2 size={14} className="activity-indicator-spin" aria-hidden="true" />
      ) : hasAttention ? (
        <AlertCircle size={14} aria-hidden="true" />
      ) : (
        <Activity size={14} aria-hidden="true" />
      )}
      <span className="activity-indicator-label">{label}</span>
    </button>
  )
}
