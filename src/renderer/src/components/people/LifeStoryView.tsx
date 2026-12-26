import { useCallback, useEffect, useRef, useState } from 'react'
import { Play, RefreshCw, RotateCcw, Sparkles, Columns, Clock } from 'lucide-react'
import type {
  LifeStoryGrouping,
  LifeStoryPhotoDto,
  LifeStoryViewMode,
  PeopleGetLifeStoryResponse
} from '../../../../shared/validation/people-ipc-schemas'
import { PhotoThumbnailImg } from './PeopleMedia'
import { ThenAndNowView } from './ThenAndNowView'
import { LifeStorySlideshowModal } from './LifeStorySlideshowModal'

export interface LifeStoryViewProps {
  readonly identityId: string
  readonly displayName: string
  readonly confirmedOnly: boolean
  readonly onOpenPhoto: (fileLocationId: number) => void
}

const GROUPING_LABELS: Array<{ value: LifeStoryGrouping; label: string }> = [
  { value: 'earliest', label: 'Earliest to latest' },
  { value: 'latest', label: 'Latest to earliest' },
  { value: 'year', label: 'By year' },
  { value: 'month', label: 'By month' },
  { value: 'age', label: 'By age' },
  { value: 'life_stage', label: 'By life stage' }
]

/**
 * Consumer-friendly Life Story experience inside an individual's People & Pets
 * profile: chronological timeline (6 views), Watch Them Grow milestone picks,
 * Then & Now side-by-side comparison, and accessible Slideshow.
 */
export function LifeStoryView({
  identityId,
  displayName,
  confirmedOnly,
  onOpenPhoto
}: LifeStoryViewProps) {
  const [story, setStory] = useState<PeopleGetLifeStoryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<LifeStoryViewMode>('timeline')
  const [grouping, setGrouping] = useState<LifeStoryGrouping>('earliest')
  const [dateFrom, setDateFrom] = useState<string>('')
  const [dateTo, setDateTo] = useState<string>('')
  const [replacingSlotKey, setReplacingSlotKey] = useState<string | null>(null)
  const [slideshowPhotos, setSlideshowPhotos] = useState<readonly LifeStoryPhotoDto[] | null>(null)
  const [slideshowTitle, setSlideshowTitle] = useState('')
  const reqSeqRef = useRef(0)

  const loadStory = useCallback(
    async (overrides?: {
      grouping?: LifeStoryGrouping
      dateFrom?: string | null
      dateTo?: string | null
    }) => {
      if (typeof window.api?.getIdentityLifeStory !== 'function') {
        setLoading(false)
        setError('Life Story is unavailable right now.')
        return
      }
      const seq = ++reqSeqRef.current
      setLoading(true)
      setError(null)
      try {
        const res = await window.api.getIdentityLifeStory({
          identityId,
          confirmedOnly,
          ...(overrides?.grouping ? { grouping: overrides.grouping } : {}),
          ...(overrides?.dateFrom !== undefined ? { dateFrom: overrides.dateFrom } : {}),
          ...(overrides?.dateTo !== undefined ? { dateTo: overrides.dateTo } : {})
        })
        if (reqSeqRef.current !== seq) return
        setStory(res)
        setViewMode(res.preferences.viewMode)
        setGrouping(overrides?.grouping ?? res.preferences.grouping)
        setDateFrom(
          overrides?.dateFrom !== undefined
            ? (overrides.dateFrom ?? '')
            : (res.preferences.dateFrom ?? '')
        )
        setDateTo(
          overrides?.dateTo !== undefined
            ? (overrides.dateTo ?? '')
            : (res.preferences.dateTo ?? '')
        )
      } catch (err) {
        if (reqSeqRef.current !== seq) return
        setError(err instanceof Error ? err.message : 'Could not load Life Story.')
      } finally {
        if (reqSeqRef.current === seq) setLoading(false)
      }
    },
    [identityId, confirmedOnly]
  )

  useEffect(() => {
    if (typeof window.api?.getIdentityLifeStory !== 'function') {
      queueMicrotask(() => {
        setError('Life Story is unavailable right now.')
        setLoading(false)
      })
      return
    }
    let cancelled = false
    const seq = ++reqSeqRef.current
    void window.api
      .getIdentityLifeStory({ identityId, confirmedOnly })
      .then((res) => {
        if (cancelled || reqSeqRef.current !== seq) return
        setStory(res)
        setError(null)
        setViewMode(res.preferences.viewMode)
        setGrouping(res.preferences.grouping)
        setDateFrom(res.preferences.dateFrom ?? '')
        setDateTo(res.preferences.dateTo ?? '')
      })
      .catch((err) => {
        if (cancelled || reqSeqRef.current !== seq) return
        setError(err instanceof Error ? err.message : 'Could not load Life Story.')
      })
      .finally(() => {
        if (!cancelled && reqSeqRef.current === seq) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [identityId, confirmedOnly])

  const savePrefs = useCallback(
    (patch: {
      viewMode?: LifeStoryViewMode
      grouping?: LifeStoryGrouping
      dateFrom?: string | null
      dateTo?: string | null
      slideshowIntervalMs?: number
      slideshowRepeat?: boolean
      slideshowShowCaptions?: boolean
    }) => {
      void window.api
        ?.updateLifeStoryPreferences?.({
          identityId,
          ...patch
        })
        ?.catch(() => {
          // Non-blocking preference save failure
        })
    },
    [identityId]
  )

  const handleModeChange = (next: LifeStoryViewMode) => {
    setViewMode(next)
    savePrefs({ viewMode: next })
  }

  const handleGroupingChange = (next: LifeStoryGrouping) => {
    setGrouping(next)
    savePrefs({ grouping: next })
    void loadStory({ grouping: next, dateFrom: dateFrom || null, dateTo: dateTo || null })
  }

  const handleMilestoneAction = async (
    action: 'select' | 'exclude' | 'restore_slot' | 'restore_all',
    slotKey?: string,
    fileLocationId?: number
  ) => {
    if (!window.api?.setMilestoneOverride) return
    try {
      await window.api.setMilestoneOverride({
        identityId,
        action,
        ...(slotKey ? { slotKey } : {}),
        ...(fileLocationId ? { fileLocationId } : {})
      })
      setReplacingSlotKey(null)
      await loadStory({ grouping, dateFrom: dateFrom || null, dateTo: dateTo || null })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update milestone selection.')
    }
  }

  if (loading && !story) {
    return (
      <div className="life-story-loading" role="status">
        Loading {displayName}&rsquo;s Life Story…
      </div>
    )
  }

  if (error) {
    return (
      <div className="life-story-error" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadStory()}>
          <RefreshCw size={14} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  }

  if (!story) return null

  const milestonePhotos = story.milestones.map((m) => m.selected)

  return (
    <section
      className="life-story-panel"
      data-testid="life-story-panel"
      aria-label={`${displayName} Life Story`}
    >
      <div className="life-story-toolbar">
        <div className="life-story-tabs" role="tablist" aria-label="Life Story views">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'timeline'}
            className={`btn btn-sm ${viewMode === 'timeline' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="life-story-tab-timeline"
            onClick={() => handleModeChange('timeline')}
          >
            <Clock size={14} aria-hidden="true" />
            <span>Timeline</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'milestones'}
            className={`btn btn-sm ${viewMode === 'milestones' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="life-story-tab-milestones"
            onClick={() => handleModeChange('milestones')}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>Watch Them Grow ({story.milestones.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'then_and_now'}
            className={`btn btn-sm ${viewMode === 'then_and_now' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="life-story-tab-then-now"
            onClick={() => handleModeChange('then_and_now')}
          >
            <Columns size={14} aria-hidden="true" />
            <span>Then &amp; Now</span>
          </button>
        </div>

        <div className="life-story-toolbar-right">
          {viewMode === 'timeline' && (
            <select
              aria-label="Timeline order and grouping"
              data-testid="life-story-grouping-select"
              value={grouping}
              onChange={(e) => handleGroupingChange(e.target.value as LifeStoryGrouping)}
            >
              {GROUPING_LABELS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          {story.datedPhotos.length > 0 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="life-story-play-slideshow-btn"
              onClick={() => {
                const useMilestones = viewMode === 'milestones' && milestonePhotos.length > 0
                setSlideshowPhotos(useMilestones ? milestonePhotos : story.datedPhotos)
                setSlideshowTitle(
                  useMilestones ? `${displayName} — Milestones` : `${displayName} — Life Story`
                )
              }}
            >
              <Play size={14} aria-hidden="true" />
              <span>
                {viewMode === 'milestones' && milestonePhotos.length > 0
                  ? 'Play milestones'
                  : 'Play slideshow'}
              </span>
            </button>
          )}
        </div>
      </div>

      {story.coverageNotice && (
        <p className="sub-text life-story-notice" role="status">
          {story.coverageNotice}
        </p>
      )}

      {viewMode === 'milestones' && (
        <div className="life-story-milestones" data-testid="life-story-milestones-view">
          <div className="life-story-filter-row">
            <label>
              <span>From</span>
              <input
                type="date"
                aria-label="Milestone start date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
              />
            </label>
            <label>
              <span>To</span>
              <input
                type="date"
                aria-label="Milestone end date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => {
                const fromVal = dateFrom || null
                const toVal = dateTo || null
                savePrefs({ dateFrom: fromVal, dateTo: toVal })
                void loadStory({ grouping, dateFrom: fromVal, dateTo: toVal })
              }}
            >
              Apply range
            </button>
            {(dateFrom || dateTo) && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                data-testid="milestones-clear-range-btn"
                onClick={() => {
                  setDateFrom('')
                  setDateTo('')
                  savePrefs({ dateFrom: null, dateTo: null })
                  void loadStory({ grouping, dateFrom: null, dateTo: null })
                }}
              >
                Clear range
              </button>
            )}
            {(story.milestones.some((m) => m.isManualOverride) ||
              story.excludedMilestoneFileIds.length > 0) && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                data-testid="milestones-restore-auto-btn"
                onClick={() => void handleMilestoneAction('restore_all')}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>Restore automatic picks</span>
              </button>
            )}
          </div>

          {story.milestones.length === 0 ? (
            <p className="life-story-empty">
              No reliably dated photos match this range yet. Unknown-date photos are kept below.
            </p>
          ) : (
            <div className="life-story-grid">
              {story.milestones.map((slot) => {
                const p = slot.selected
                const isReplacing = replacingSlotKey === slot.slotKey
                return (
                  <article
                    key={slot.slotKey}
                    className="life-story-card"
                    data-testid={`milestone-card-${slot.slotKey}`}
                  >
                    <button
                      type="button"
                      className="life-story-thumb-btn"
                      aria-label={`Open ${displayName} — ${slot.slotLabel}`}
                      onClick={() => onOpenPhoto(p.fileLocationId)}
                    >
                      <PhotoThumbnailImg
                        photo={{
                          fileLocationId: p.fileLocationId,
                          byteSize: p.byteSize,
                          filesystemMtimeMs: p.mtimeMs
                        }}
                        alt={`${displayName} — ${slot.slotLabel}`}
                      />
                    </button>
                    <div className="life-story-card-body">
                      <strong>{slot.slotLabel}</strong>
                      <span className="sub-text">{p.captureDateDisplay ?? p.captureDate}</span>
                      <span className="life-story-reason">{slot.selectionReason}</span>
                      <div className="life-story-card-actions">
                        {slot.alternatives.length > 0 && (
                          <button
                            type="button"
                            className="btn-link"
                            data-testid={`milestone-replace-btn-${slot.slotKey}`}
                            onClick={() => setReplacingSlotKey(isReplacing ? null : slot.slotKey)}
                          >
                            {isReplacing ? 'Cancel' : 'Replace'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-link"
                          data-testid={`milestone-exclude-btn-${slot.slotKey}`}
                          onClick={() =>
                            void handleMilestoneAction('exclude', slot.slotKey, p.fileLocationId)
                          }
                        >
                          Hide from milestones
                        </button>
                        {slot.isManualOverride && (
                          <button
                            type="button"
                            className="btn-link"
                            onClick={() => void handleMilestoneAction('restore_slot', slot.slotKey)}
                          >
                            Use automatic
                          </button>
                        )}
                      </div>
                      {isReplacing && (
                        <div
                          className="milestone-alternatives"
                          data-testid={`milestone-alternatives-${slot.slotKey}`}
                        >
                          {slot.alternatives.map((alt) => (
                            <button
                              key={alt.fileLocationId}
                              type="button"
                              className="milestone-alt-btn"
                              aria-label={`Use ${alt.fileName}`}
                              onClick={() =>
                                void handleMilestoneAction(
                                  'select',
                                  slot.slotKey,
                                  alt.fileLocationId
                                )
                              }
                            >
                              <PhotoThumbnailImg
                                photo={{
                                  fileLocationId: alt.fileLocationId,
                                  byteSize: alt.byteSize,
                                  filesystemMtimeMs: alt.mtimeMs
                                }}
                                alt={alt.fileName}
                              />
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      )}

      {viewMode === 'then_and_now' && (
        <ThenAndNowView
          displayName={displayName}
          datedPhotos={story.datedPhotos}
          defaultThenId={story.thenAndNowDefault?.thenPhoto?.fileLocationId ?? null}
          defaultNowId={story.thenAndNowDefault?.nowPhoto?.fileLocationId ?? null}
          onOpenPhoto={onOpenPhoto}
        />
      )}

      {viewMode === 'timeline' && (
        <div className="life-story-timeline" data-testid="life-story-timeline-view">
          {story.datedPhotos.length === 0 ? (
            <p className="life-story-empty">
              No reliably dated photos of {displayName} yet. Photos with unknown or unreliable dates
              are shown in their own section below.
            </p>
          ) : (
            story.groups.map((group) => (
              <div
                key={group.key}
                className="life-story-group"
                data-testid={`life-story-group-${group.key}`}
              >
                <h4 className="life-story-group-heading">
                  {group.label} <span className="sub-text">({group.photos.length})</span>
                </h4>
                <div className="life-story-grid">
                  {group.photos.map((p) => (
                    <article key={p.fileLocationId} className="life-story-card">
                      <button
                        type="button"
                        className="life-story-thumb-btn"
                        aria-label={`Open ${displayName} on ${p.captureDateDisplay ?? p.captureDate}`}
                        onClick={() => onOpenPhoto(p.fileLocationId)}
                      >
                        <PhotoThumbnailImg
                          photo={{
                            fileLocationId: p.fileLocationId,
                            byteSize: p.byteSize,
                            filesystemMtimeMs: p.mtimeMs
                          }}
                          alt={`${displayName} on ${p.captureDateDisplay ?? p.captureDate}`}
                        />
                      </button>
                      <div className="life-story-card-body">
                        <strong>{p.captureDateDisplay ?? p.captureDate}</strong>
                        <div className="life-story-badges">
                          {p.ageLabel && <span className="life-story-pill">{p.ageLabel}</span>}
                          {p.lifeStage && <span className="life-story-pill">{p.lifeStage}</span>}
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            ))
          )}

          {story.gaps.length > 0 && (
            <details className="life-story-gaps">
              <summary>
                {story.gaps.length} timeline gap{story.gaps.length === 1 ? '' : 's'}
              </summary>
              <ul>
                {story.gaps.map((g, i) => (
                  <li key={`${g.fromDate}-${g.toDate}-${i}`}>{g.label}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {story.unknownDatePhotos.length > 0 && (
        <section className="life-story-unknown" data-testid="life-story-unknown-section">
          <h4>Date unknown ({story.unknownDatePhotos.length})</h4>
          <p className="sub-text">
            These photos do not have a reliable capture date, so they are kept separate from the
            dated timeline.
          </p>
          <div className="life-story-grid">
            {story.unknownDatePhotos.map((p) => (
              <article key={p.fileLocationId} className="life-story-card">
                <button
                  type="button"
                  className="life-story-thumb-btn"
                  aria-label={`Open ${p.fileName}`}
                  onClick={() => onOpenPhoto(p.fileLocationId)}
                >
                  <PhotoThumbnailImg
                    photo={{
                      fileLocationId: p.fileLocationId,
                      byteSize: p.byteSize,
                      filesystemMtimeMs: p.mtimeMs
                    }}
                    alt={p.fileName}
                  />
                </button>
                <div className="life-story-card-body">
                  <span className="sub-text">{p.captureDateDisplay ?? 'Date unknown'}</span>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {slideshowPhotos && (
        <LifeStorySlideshowModal
          open={true}
          title={slideshowTitle}
          photos={slideshowPhotos}
          initialIntervalMs={story.preferences.slideshowIntervalMs}
          initialRepeat={story.preferences.slideshowRepeat}
          initialShowCaptions={story.preferences.slideshowShowCaptions}
          onSavePreferences={(prefs) => savePrefs(prefs)}
          onClose={() => setSlideshowPhotos(null)}
        />
      )}
    </section>
  )
}
