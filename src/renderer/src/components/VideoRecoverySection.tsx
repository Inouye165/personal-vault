import React, { useCallback, useEffect, useState } from 'react'
import type {
  VideoIntegrityReportDto,
  VideoRecoveryRecordDto,
  VideoToolStatusResponse
} from '../../../shared/validation/video-doc-visual-schemas'

export interface VideoRecoverySectionProps {
  readonly locationId: number
  readonly className?: string
  readonly onPlayDerived?: (recoveryId: number) => void | Promise<void>
  readonly playingDerived?: boolean
  readonly onPlayOriginal?: () => void
}

export function VideoRecoverySection({
  locationId,
  className,
  onPlayDerived,
  playingDerived,
  onPlayOriginal
}: VideoRecoverySectionProps): React.JSX.Element | null {
  const [tools, setTools] = useState<VideoToolStatusResponse | null>(null)
  const [report, setReport] = useState<VideoIntegrityReportDto | null>(null)
  const [history, setHistory] = useState<VideoRecoveryRecordDto[]>([])
  const [busyMode, setBusyMode] = useState<string | null>(null)
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showDetails, setShowDetails] = useState(false)

  const hasApi =
    typeof (window.api as { getVideoToolStatus?: unknown } | undefined)?.getVideoToolStatus ===
      'function' &&
    typeof (window.api as { checkVideoIntegrity?: unknown } | undefined)?.checkVideoIntegrity ===
      'function'

  useEffect(() => {
    if (!hasApi) return
    let cancelled = false
    void (async () => {
      try {
        const [toolRes, histRes] = await Promise.all([
          window.api.getVideoToolStatus(),
          window.api.getVideoRecoveryHistory(locationId)
        ])
        if (!cancelled) {
          setTools(toolRes)
          setHistory(histRes.records)
          setReport(null)
          setError(null)
          setShowDetails(false)
        }
      } catch {
        if (!cancelled) {
          setError('Unable to load video check status. Please try again.')
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [hasApi, locationId])

  const handleCheck = useCallback(async () => {
    if (!hasApi) return
    setBusyMode('check')
    setError(null)
    try {
      const next = await window.api.checkVideoIntegrity(locationId)
      setReport(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check this video.')
    } finally {
      setBusyMode(null)
    }
  }, [hasApi, locationId])

  const handleRecover = useCallback(
    async (mode: 'remux' | 'playable_copy' | 'partial_recovery') => {
      if (!hasApi) return
      const jobId = `vid-${locationId}-${Date.now()}`
      setBusyMode(mode)
      setActiveJobId(jobId)
      setError(null)
      try {
        const rec = await window.api.recoverVideo(locationId, mode, jobId)
        setHistory((prev) => [rec, ...prev])
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not create a recovered copy.')
      } finally {
        setBusyMode(null)
        setActiveJobId(null)
      }
    },
    [hasApi, locationId]
  )

  const handleCancel = useCallback(async () => {
    if (!activeJobId) return
    try {
      await window.api.cancelVideoOperation(activeJobId)
    } catch {
      // ignore cancel errors
    }
  }, [activeJobId])

  if (!hasApi) return null

  const latest = history[0] ?? null

  return (
    <div
      className={className}
      data-testid="video-recovery-section"
      style={{
        marginTop: 12,
        padding: 12,
        borderRadius: 8,
        border: '1px solid var(--border-subtle, rgba(255,255,255,0.14))',
        background: 'var(--surface-elevated, rgba(255,255,255,0.04))',
        fontSize: 13
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busyMode !== null}
          onClick={() => void handleCheck()}
          data-testid="video-check-btn"
        >
          {busyMode === 'check' ? 'Checking video…' : 'Check video'}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busyMode !== null || !tools?.capabilities.videoRepair}
          onClick={() => void handleRecover('remux')}
          data-testid="video-repair-btn"
        >
          {busyMode === 'remux' ? 'Repairing…' : 'Try repair'}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busyMode !== null || !tools?.capabilities.videoConversion}
          onClick={() => void handleRecover('playable_copy')}
          data-testid="video-playable-copy-btn"
        >
          {busyMode === 'playable_copy' ? 'Creating copy…' : 'Create playable copy'}
        </button>
        {activeJobId && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleCancel()}
            data-testid="video-cancel-btn"
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => setShowDetails((prev) => !prev)}
          data-testid="video-details-toggle"
        >
          {showDetails ? 'Hide details' : 'Show details'}
        </button>
      </div>

      {tools && !tools.available && (
        <p style={{ margin: '8px 0 0', opacity: 0.85 }} data-testid="video-tools-notice">
          {tools.plainSummary}
        </p>
      )}

      {error && (
        <p
          role="alert"
          style={{ margin: '8px 0 0', color: 'var(--color-danger, #f87171)' }}
          data-testid="video-recovery-error"
        >
          {error}
        </p>
      )}

      {report && (
        <p style={{ margin: '8px 0 0' }} data-testid="video-integrity-summary">
          <strong>Status:</strong> {report.plainSummary}
          {report.extensionMismatch && ' (Filename extension does not match actual video content.)'}
        </p>
      )}

      {latest && (
        <div
          style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}
          data-testid="video-recovery-latest"
        >
          <p style={{ margin: 0 }}>
            <strong>
              {latest.status === 'partial_recovery'
                ? 'Latest copy (Partial recovered copy):'
                : 'Latest copy:'}
            </strong>{' '}
            {latest.plainSummary}
            {latest.comparisonNotes ? ` (${latest.comparisonNotes})` : ''}
          </p>
          {latest.decodeVerified &&
            (latest.derivedPath ||
              latest.status === 'recovered' ||
              latest.status === 'playable_copy_created' ||
              latest.status === 'partial_recovery') &&
            onPlayDerived &&
            !playingDerived && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  void Promise.resolve(onPlayDerived(latest.id)).then(async () => {
                    if (!latest.derivedPath) {
                      try {
                        const refreshed = await window.api.getVideoRecoveryHistory(locationId)
                        setHistory(refreshed.records)
                      } catch {
                        // ignore refresh failure
                      }
                    }
                  })
                }}
                data-testid="video-play-recovered-btn"
              >
                {latest.mode === 'remux' ? 'Play repaired video' : 'Play compatible copy'}
              </button>
            )}
          {playingDerived && onPlayOriginal && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onPlayOriginal}
              data-testid="video-play-original-btn"
            >
              Switch back to original
            </button>
          )}
        </div>
      )}

      {showDetails && (
        <div style={{ marginTop: 8, opacity: 0.85, fontSize: 12 }} data-testid="video-details">
          <div>
            Original file preservation: Always kept read-only; recovered copies are saved
            separately.
          </div>
          {report && (
            <div>
              Container: {report.detectedFormat} · Codec: {report.codecLabel ?? 'Unknown'} ·
              Dimensions:{' '}
              {report.widthPx && report.heightPx
                ? `${report.widthPx}×${report.heightPx}`
                : 'Unknown'}{' '}
              · Check level: {report.integrityLevel}
            </div>
          )}
          {tools?.ffmpegVersion && <div>Media tools: {tools.ffmpegVersion}</div>}
          {latest?.derivedPath && <div>Derived copy path: {latest.derivedPath}</div>}
          {history.length > 0 && <div>Recovery attempts recorded: {history.length}</div>}
        </div>
      )}
    </div>
  )
}
