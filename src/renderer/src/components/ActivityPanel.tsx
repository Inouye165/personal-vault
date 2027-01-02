import { AlertCircle, CheckCircle2, Clock, Pause, Play, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef, type RefObject } from 'react'
import { useFocusTrap } from '../hooks/useFocusTrap'
import type {
  UnifiedActivityAction,
  UnifiedActivityState,
  UnifiedActivityTask
} from '../hooks/useUnifiedActivity'
import type { NavigationTab } from '../../../shared/validation/ipc-schemas'

export interface ActivityPanelProps {
  readonly activity: UnifiedActivityState
  readonly triggerRef: RefObject<HTMLButtonElement | null>
  readonly onOpenDetails?: (tab: NavigationTab, taskId: string) => void
}

function StatusIcon({ status }: { status: UnifiedActivityTask['status'] }) {
  switch (status) {
    case 'needs_attention':
      return (
        <AlertCircle size={14} className="activity-status-icon is-attention" aria-hidden="true" />
      )
    case 'completed':
    case 'completed_with_skipped':
      return <CheckCircle2 size={14} className="activity-status-icon is-done" aria-hidden="true" />
    case 'paused':
      return <Pause size={14} className="activity-status-icon is-paused" aria-hidden="true" />
    default:
      return <Clock size={14} className="activity-status-icon" aria-hidden="true" />
  }
}

interface ActivityTaskRowProps {
  readonly task: UnifiedActivityTask
  readonly isPending: boolean
  readonly onAction: (action: UnifiedActivityAction) => void
  readonly onOpenDetails?: (tab: NavigationTab, taskId: string) => void
}

function ActivityTaskRow({ task, isPending, onAction, onOpenDetails }: ActivityTaskRowProps) {
  const showDeterminate = task.percent !== null && task.total !== null && task.completed !== null
  const showIndeterminate = task.indeterminate && task.status === 'working' && !showDeterminate
  const hasActions =
    task.supportsPause ||
    task.supportsResume ||
    task.supportsCancel ||
    task.supportsRetry ||
    Boolean(onOpenDetails)

  return (
    <li className={`activity-task-item is-${task.status}`} data-testid={`activity-task-${task.id}`}>
      <div className="activity-task-header">
        <div className="activity-task-title-wrap">
          <StatusIcon status={task.status} />
          <span className="activity-task-title">{task.title}</span>
        </div>
        <span className={`activity-task-status-pill is-${task.status}`}>{task.statusLabel}</span>
      </div>

      <p className="activity-task-detail">{task.detail}</p>

      {(showDeterminate || showIndeterminate) && (
        <div className="activity-task-progress-row">
          {showDeterminate ? (
            <>
              <progress
                className="activity-progress-bar"
                value={task.percent!}
                max={100}
                aria-label={`${task.title} progress`}
              />
              <span className="activity-task-percent">
                {task.completed!.toLocaleString()} / {task.total!.toLocaleString()} ({task.percent}
                %)
              </span>
            </>
          ) : (
            <>
              <progress
                className="activity-progress-bar is-indeterminate"
                aria-label={`${task.title} in progress`}
              />
              <span className="activity-task-percent">Working…</span>
            </>
          )}
        </div>
      )}

      {hasActions && (
        <div className="activity-task-actions">
          {task.supportsPause && (
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={isPending}
              onClick={() => onAction('pause')}
            >
              <Pause size={12} aria-hidden="true" />
              <span>Pause</span>
            </button>
          )}
          {task.supportsResume && (
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={isPending}
              onClick={() => onAction('resume')}
            >
              <Play size={12} aria-hidden="true" />
              <span>Resume</span>
            </button>
          )}
          {task.supportsRetry && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={isPending}
              onClick={() => onAction('retry')}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>Retry</span>
            </button>
          )}
          {task.supportsCancel && (
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={isPending}
              onClick={() => onAction('cancel')}
            >
              <X size={12} aria-hidden="true" />
              <span>Cancel</span>
            </button>
          )}
          {onOpenDetails && (
            <button
              type="button"
              className="btn btn-ghost btn-xs activity-details-btn"
              onClick={() => onOpenDetails(task.detailsTab, task.id)}
            >
              Details
            </button>
          )}
        </div>
      )}
    </li>
  )
}

export function ActivityPanel({ activity, triggerRef, onOpenDetails }: ActivityPanelProps) {
  const {
    activeTasks,
    attentionTasks,
    recentTasks,
    isPanelOpen,
    setIsPanelOpen,
    runAction,
    pendingActionTaskId,
    actionError,
    clearActionError
  } = activity

  const panelRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)

  const handleClose = () => {
    setIsPanelOpen(false)
  }

  useFocusTrap({
    isOpen: isPanelOpen,
    isModal: false,
    containerRef: panelRef,
    onClose: handleClose,
    restoreFocusTo: () => triggerRef.current
  })

  useEffect(() => {
    if (!isPanelOpen) return
    closeBtnRef.current?.focus()
  }, [isPanelOpen])

  useEffect(() => {
    if (!isPanelOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return
      }
      setIsPanelOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [isPanelOpen, setIsPanelOpen, triggerRef])

  if (!isPanelOpen) return null

  const isEmpty =
    activeTasks.length === 0 && attentionTasks.length === 0 && recentTasks.length === 0

  const handleDetails = onOpenDetails
    ? (tab: NavigationTab, taskId: string) => {
        setIsPanelOpen(false)
        onOpenDetails(tab, taskId)
      }
    : undefined

  return (
    <div
      ref={panelRef}
      id="activity-panel"
      className="activity-panel"
      data-testid="activity-panel"
      role="dialog"
      aria-modal="false"
      aria-labelledby="activity-panel-title"
    >
      <div className="activity-panel-header">
        <h2 id="activity-panel-title" className="activity-panel-title">
          Background activity
        </h2>
        <button
          ref={closeBtnRef}
          type="button"
          className="activity-panel-close-btn"
          data-testid="activity-panel-close-btn"
          aria-label="Close background activity"
          onClick={handleClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      {actionError && (
        <div className="activity-action-error" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Dismiss error"
            onClick={clearActionError}
          >
            Dismiss
          </button>
        </div>
      )}

      {isEmpty ? (
        <div className="activity-empty-state" data-testid="activity-empty-state">
          <p className="activity-empty-title">Nothing running right now</p>
          <p className="activity-empty-subtitle">
            Folder scans, vault copies, search preparation, and backups will appear here.
          </p>
        </div>
      ) : (
        <div className="activity-panel-body">
          {attentionTasks.length > 0 && (
            <section className="activity-group" aria-labelledby="activity-group-attention">
              <h3 id="activity-group-attention" className="activity-group-title is-attention">
                Needs attention ({attentionTasks.length})
              </h3>
              <ul className="activity-task-list">
                {attentionTasks.map((task) => (
                  <ActivityTaskRow
                    key={task.id}
                    task={task}
                    isPending={pendingActionTaskId === task.id}
                    onAction={(action) => void runAction(task.id, action)}
                    onOpenDetails={handleDetails}
                  />
                ))}
              </ul>
            </section>
          )}

          {activeTasks.length > 0 && (
            <section className="activity-group" aria-labelledby="activity-group-active">
              <h3 id="activity-group-active" className="activity-group-title">
                Active ({activeTasks.length})
              </h3>
              <ul className="activity-task-list">
                {activeTasks.map((task) => (
                  <ActivityTaskRow
                    key={task.id}
                    task={task}
                    isPending={pendingActionTaskId === task.id}
                    onAction={(action) => void runAction(task.id, action)}
                    onOpenDetails={handleDetails}
                  />
                ))}
              </ul>
            </section>
          )}

          {recentTasks.length > 0 && (
            <section className="activity-group" aria-labelledby="activity-group-recent">
              <h3 id="activity-group-recent" className="activity-group-title">
                Recent ({recentTasks.length})
              </h3>
              <ul className="activity-task-list">
                {recentTasks.map((task) => (
                  <ActivityTaskRow
                    key={task.id}
                    task={task}
                    isPending={pendingActionTaskId === task.id}
                    onAction={(action) => void runAction(task.id, action)}
                    onOpenDetails={handleDetails}
                  />
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  )
}
