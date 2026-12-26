import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Maximize,
  Minimize,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Subtitles,
  X
} from 'lucide-react'
import type { LifeStoryPhotoDto } from '../../../../shared/validation/people-ipc-schemas'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import { useMediaQuery } from '../../hooks/useMediaQuery'

export interface LifeStorySlideshowModalProps {
  readonly open: boolean
  readonly title: string
  readonly photos: readonly LifeStoryPhotoDto[]
  readonly initialIntervalMs?: number
  readonly initialRepeat?: boolean
  readonly initialShowCaptions?: boolean
  readonly onSavePreferences?: (prefs: {
    slideshowIntervalMs: number
    slideshowRepeat: boolean
    slideshowShowCaptions: boolean
  }) => void
  readonly onClose: () => void
}

const MAX_PRELOAD_CACHE = 5
const PRELOAD_AHEAD = 2

/**
 * Accessible chronological slideshow with bounded image preloading (max 5 LRU
 * entries, 2-ahead prefetch), keyboard controls, fullscreen, reduced-motion
 * respect, and resilient fallback for unavailable or damaged images.
 */
export function LifeStorySlideshowModal({
  open,
  title,
  photos,
  initialIntervalMs = 4000,
  initialRepeat = false,
  initialShowCaptions = true,
  onSavePreferences,
  onClose
}: LifeStorySlideshowModalProps) {
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const containerRef = useRef<HTMLDivElement>(null)
  const inFlightRef = useRef<Set<number>>(new Set())
  const cacheRef = useRef<Map<number, string | 'error'>>(new Map())
  const isOpenRef = useRef(open)

  const [cache, setCache] = useState<Map<number, string | 'error'>>(() => new Map())
  const [index, setIndex] = useState(0)
  const [isPlaying, setIsPlaying] = useState(true)
  const [intervalMs, setIntervalMs] = useState(initialIntervalMs)
  const [repeat, setRepeat] = useState(initialRepeat)
  const [showCaptions, setShowCaptions] = useState(initialShowCaptions)
  const [isFullscreen, setIsFullscreen] = useState(false)

  useEffect(() => {
    isOpenRef.current = open
    if (!open) {
      inFlightRef.current.clear()
      cacheRef.current = new Map()
    }
  }, [open])

  const handleClose = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {})
      return
    }
    inFlightRef.current.clear()
    cacheRef.current = new Map()
    setCache(new Map())
    setIndex(0)
    setIsPlaying(true)
    onClose()
  }, [onClose])

  useFocusTrap({
    isOpen: open,
    isModal: true,
    containerRef,
    onClose: handleClose
  })

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // Bounded preload for current + next 2 images
  useEffect(() => {
    if (!open || photos.length === 0) return

    const commitCache = (id: number, value: string | 'error') => {
      if (!isOpenRef.current) return
      setCache((prev) => {
        const next = new Map(prev)
        next.set(id, value)
        while (next.size > MAX_PRELOAD_CACHE) {
          const oldestKey = next.keys().next().value
          if (oldestKey === undefined) break
          next.delete(oldestKey)
        }
        cacheRef.current = next
        return next
      })
    }

    const ensureLoaded = async (photo: LifeStoryPhotoDto) => {
      const id = photo.fileLocationId
      if (cacheRef.current.has(id) || inFlightRef.current.has(id)) return
      inFlightRef.current.add(id)
      try {
        let dataUrl: string | null = null
        if (window.api?.getOriginalPhoto) {
          const orig = await window.api.getOriginalPhoto({ locationId: id })
          if (orig?.status === 'ready' && orig.dataUrl) dataUrl = orig.dataUrl
        }
        if (!dataUrl && window.api?.getThumbnail) {
          const thumb = await window.api.getThumbnail({
            locationId: id,
            expectedByteSize: photo.byteSize,
            expectedMtimeMs: photo.mtimeMs
          })
          if (thumb?.status === 'ready' && thumb.dataUrl) dataUrl = thumb.dataUrl
        }
        commitCache(id, dataUrl ?? 'error')
      } catch {
        commitCache(id, 'error')
      } finally {
        inFlightRef.current.delete(id)
      }
    }

    for (let offset = 0; offset <= PRELOAD_AHEAD; offset++) {
      const targetIdx = index + offset
      const item =
        targetIdx < photos.length
          ? photos[targetIdx]
          : repeat
            ? photos[targetIdx % photos.length]
            : undefined
      if (item) void ensureLoaded(item)
    }
  }, [open, index, photos, repeat])

  // Auto-advance timer (no setState inside updater)
  useEffect(() => {
    if (!open || !isPlaying || photos.length <= 1) return
    const timer = window.setInterval(() => {
      if (index + 1 < photos.length) {
        setIndex(index + 1)
      } else if (repeat) {
        setIndex(0)
      } else {
        setIsPlaying(false)
      }
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [open, isPlaying, index, photos.length, intervalMs, repeat])

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {})
    } else if (typeof el.requestFullscreen === 'function') {
      void el.requestFullscreen().catch(() => {})
    }
  }, [])

  // Keyboard shortcuts
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT')) return
      if (e.key === 'ArrowRight') {
        e.preventDefault()
        setIndex((c) => Math.min(photos.length - 1, c + 1))
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setIndex((c) => Math.max(0, c - 1))
      } else if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        if (target?.tagName === 'BUTTON' && e.key === ' ') return
        e.preventDefault()
        setIsPlaying((p) => !p)
      } else if (e.key === 'Home') {
        e.preventDefault()
        setIndex(0)
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault()
        toggleFullscreen()
      } else if (e.key.toLowerCase() === 'c') {
        e.preventDefault()
        setShowCaptions((s) => !s)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, photos.length, toggleFullscreen])

  if (!open || photos.length === 0) return null

  const safeIdx = Math.min(index, photos.length - 1)
  const current = photos[safeIdx]!
  const cached = cache.get(current.fileLocationId)

  const captionParts = [
    current.captureDateDisplay ?? current.captureDate ?? 'Date unknown',
    current.ageLabel,
    current.lifeStage
  ].filter(Boolean)

  return (
    <div
      ref={containerRef}
      className={`slideshow-modal-backdrop${reducedMotion ? ' is-reduced-motion' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`${title} slideshow`}
      data-testid="life-story-slideshow-modal"
    >
      <div className="slideshow-header">
        <div className="slideshow-title-wrap">
          <strong>{title}</strong>
          <span className="slideshow-counter" aria-live="polite">
            {safeIdx + 1} of {photos.length}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-testid="slideshow-close-btn"
          aria-label="Close slideshow"
          onClick={handleClose}
        >
          <X size={16} aria-hidden="true" />
          <span>Close</span>
        </button>
      </div>

      <div className="slideshow-stage">
        {cached === 'error' ? (
          <div className="slideshow-error-card" data-testid="slideshow-unavailable-slide">
            <p>This photo could not be loaded right now.</p>
            <p className="sub-text">{current.fileName}</p>
          </div>
        ) : typeof cached === 'string' ? (
          <img
            key={current.fileLocationId}
            src={cached}
            alt={captionParts.join(' — ')}
            className={`slideshow-image${reducedMotion ? '' : ' slideshow-image--fade'}`}
          />
        ) : (
          <div className="slideshow-loading" aria-busy="true">
            Loading photo…
          </div>
        )}

        {showCaptions && (
          <div className="slideshow-caption" data-testid="slideshow-caption">
            {captionParts.join(' · ')}
          </div>
        )}
      </div>

      <div className="slideshow-controls">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-label="Previous photo"
          data-testid="slideshow-prev-btn"
          disabled={safeIdx <= 0}
          onClick={() => setIndex((c) => Math.max(0, c - 1))}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="slideshow-play-pause-btn"
          aria-label={isPlaying ? 'Pause slideshow' : 'Play slideshow'}
          onClick={() => setIsPlaying((p) => !p)}
        >
          {isPlaying ? (
            <Pause size={16} aria-hidden="true" />
          ) : (
            <Play size={16} aria-hidden="true" />
          )}
          <span>{isPlaying ? 'Pause' : 'Play'}</span>
        </button>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-label="Next photo"
          data-testid="slideshow-next-btn"
          disabled={safeIdx >= photos.length - 1 && !repeat}
          onClick={() => setIndex((c) => (c + 1 < photos.length ? c + 1 : repeat ? 0 : c))}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-label="Restart slideshow"
          data-testid="slideshow-restart-btn"
          onClick={() => {
            setIndex(0)
            setIsPlaying(true)
          }}
        >
          <RotateCcw size={14} aria-hidden="true" />
        </button>

        <select
          aria-label="Slide duration"
          data-testid="slideshow-duration-select"
          value={intervalMs}
          onChange={(e) => {
            const next = Number(e.target.value)
            setIntervalMs(next)
            onSavePreferences?.({
              slideshowIntervalMs: next,
              slideshowRepeat: repeat,
              slideshowShowCaptions: showCaptions
            })
          }}
        >
          <option value={2000}>2 seconds</option>
          <option value={4000}>4 seconds</option>
          <option value={6000}>6 seconds</option>
          <option value={10000}>10 seconds</option>
        </select>

        <button
          type="button"
          className={`btn btn-secondary btn-sm${repeat ? ' is-active' : ''}`}
          aria-pressed={repeat}
          aria-label="Repeat slideshow"
          data-testid="slideshow-repeat-btn"
          onClick={() => {
            const next = !repeat
            setRepeat(next)
            onSavePreferences?.({
              slideshowIntervalMs: intervalMs,
              slideshowRepeat: next,
              slideshowShowCaptions: showCaptions
            })
          }}
        >
          <Repeat size={14} aria-hidden="true" />
          <span>Repeat</span>
        </button>

        <button
          type="button"
          className={`btn btn-secondary btn-sm${showCaptions ? ' is-active' : ''}`}
          aria-pressed={showCaptions}
          aria-label="Show date and age captions"
          data-testid="slideshow-captions-btn"
          onClick={() => {
            const next = !showCaptions
            setShowCaptions(next)
            onSavePreferences?.({
              slideshowIntervalMs: intervalMs,
              slideshowRepeat: repeat,
              slideshowShowCaptions: next
            })
          }}
        >
          <Subtitles size={14} aria-hidden="true" />
          <span>Captions</span>
        </button>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          data-testid="slideshow-fullscreen-btn"
          onClick={toggleFullscreen}
        >
          {isFullscreen ? (
            <Minimize size={14} aria-hidden="true" />
          ) : (
            <Maximize size={14} aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  )
}
