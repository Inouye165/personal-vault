import { useEffect, useState, type ReactElement } from 'react'
import { Film, Play } from 'lucide-react'
import { formatMediaDuration } from './MediaViewerModal'

const MAX_CACHE_ENTRIES = 120
const MAX_CONCURRENT_EXTRACTIONS = 2
const EXTRACTION_TIMEOUT_MS = 8000
const FAILURE_TTL_MS = 60_000

const frameCache = new Map<number, string>()
const failedAtMs = new Map<number, number>()
const inFlightRequests = new Map<number, Promise<string | null>>()
const subscriberCounts = new Map<number, number>()
const queue: Array<{ readonly locationId: number; readonly run: () => Promise<void> }> = []
let activeCount = 0

function touchCache(locationId: number): string | null {
  const existing = frameCache.get(locationId)
  if (!existing) return null
  frameCache.delete(locationId)
  frameCache.set(locationId, existing)
  return existing
}

function rememberFrame(locationId: number, dataUrl: string): void {
  if (frameCache.has(locationId)) {
    frameCache.delete(locationId)
  }
  frameCache.set(locationId, dataUrl)
  failedAtMs.delete(locationId)
  while (frameCache.size > MAX_CACHE_ENTRIES) {
    const oldest = frameCache.keys().next().value
    if (oldest === undefined) break
    frameCache.delete(oldest)
  }
}

function isRecentlyFailed(locationId: number): boolean {
  const ts = failedAtMs.get(locationId)
  if (ts === undefined) return false
  if (Date.now() - ts >= FAILURE_TTL_MS) {
    failedAtMs.delete(locationId)
    return false
  }
  return true
}

function drainQueue(): void {
  while (activeCount < MAX_CONCURRENT_EXTRACTIONS && queue.length > 0) {
    const item = queue.shift()!
    if ((subscriberCounts.get(item.locationId) ?? 0) <= 0) {
      inFlightRequests.delete(item.locationId)
      continue
    }
    activeCount++
    void item.run().finally(() => {
      activeCount--
      drainQueue()
    })
  }
}

function canCaptureVideoFrame(): boolean {
  if (typeof document === 'undefined') return false
  try {
    const probe = document.createElement('canvas')
    return typeof probe.getContext === 'function' && probe.getContext('2d') !== null
  } catch {
    return false
  }
}

function extractVideoPosterDataUrl(locationId: number): Promise<string | null> {
  const cached = touchCache(locationId)
  if (cached) return Promise.resolve(cached)
  if (isRecentlyFailed(locationId)) return Promise.resolve(null)
  const existingInFlight = inFlightRequests.get(locationId)
  if (existingInFlight) return existingInFlight

  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof window.api?.prepareVideoPlayback !== 'function' ||
    !canCaptureVideoFrame()
  ) {
    return Promise.resolve(null)
  }

  const promise = new Promise<string | null>((resolve) => {
    const run = async () => {
      const hit = touchCache(locationId)
      if (hit) {
        inFlightRequests.delete(locationId)
        resolve(hit)
        return
      }
      if (isRecentlyFailed(locationId) || (subscriberCounts.get(locationId) ?? 0) <= 0) {
        inFlightRequests.delete(locationId)
        resolve(null)
        return
      }

      let token: string | null = null
      let video: HTMLVideoElement | null = null
      let timer: ReturnType<typeof setTimeout> | null = null
      let settled = false

      const finish = (url: string | null) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (video) {
          video.removeAttribute('src')
          try {
            video.load()
          } catch {
            // ignore unimplemented load in test environments
          }
          video = null
        }
        if (token && typeof window.api?.revokeVideoPlaybackToken === 'function') {
          void window.api.revokeVideoPlaybackToken({ token }).catch(() => {})
        }
        if (url) {
          rememberFrame(locationId, url)
        } else {
          failedAtMs.set(locationId, Date.now())
        }
        inFlightRequests.delete(locationId)
        resolve(url)
      }

      try {
        const res = await window.api.prepareVideoPlayback({ locationId })
        if (res.status !== 'ready' || !res.streamUrl) {
          finish(null)
          return
        }
        token = res.token

        video = document.createElement('video')
        video.crossOrigin = 'anonymous'
        video.muted = true
        video.playsInline = true
        video.preload = 'auto'

        timer = setTimeout(() => finish(null), EXTRACTION_TIMEOUT_MS)

        const captureFrame = () => {
          if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) {
            finish(null)
            return
          }
          try {
            const maxDim = 480
            const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight))
            const width = Math.max(1, Math.round(video.videoWidth * scale))
            const height = Math.max(1, Math.round(video.videoHeight * scale))
            const canvas = document.createElement('canvas')
            canvas.width = width
            canvas.height = height
            const ctx = canvas.getContext('2d')
            if (!ctx) {
              finish(null)
              return
            }
            ctx.drawImage(video, 0, 0, width, height)
            const dataUrl = canvas.toDataURL('image/jpeg', 0.82)
            finish(dataUrl.startsWith('data:image/') ? dataUrl : null)
          } catch {
            finish(null)
          }
        }

        video.addEventListener('error', () => finish(null), { once: true })
        video.addEventListener(
          'loadeddata',
          () => {
            if (!video) return
            const targetTime =
              Number.isFinite(video.duration) && video.duration > 0.5
                ? Math.min(0.6, video.duration * 0.15)
                : 0
            if (targetTime > 0.05) {
              video.addEventListener('seeked', captureFrame, { once: true })
              try {
                video.currentTime = targetTime
              } catch {
                captureFrame()
              }
            } else {
              captureFrame()
            }
          },
          { once: true }
        )

        video.src = res.streamUrl
      } catch {
        finish(null)
      }
    }

    queue.push({ locationId, run })
    drainQueue()
  })

  inFlightRequests.set(locationId, promise)
  return promise
}

export interface VideoThumbnailProps {
  readonly locationId: number
  readonly fileName: string
  readonly durationMs?: number | null
  readonly className?: string
}

export function VideoThumbnail({
  locationId,
  fileName,
  durationMs = null,
  className = ''
}: VideoThumbnailProps): ReactElement {
  const [posterUrl, setPosterUrl] = useState<string | null>(() => touchCache(locationId))
  const durationLabel = formatMediaDuration(durationMs)

  useEffect(() => {
    const cached = touchCache(locationId)
    let cancelled = false
    if (cached) {
      queueMicrotask(() => {
        if (!cancelled) setPosterUrl(cached)
      })
      return () => {
        cancelled = true
      }
    }

    queueMicrotask(() => {
      if (!cancelled) setPosterUrl(null)
    })

    subscriberCounts.set(locationId, (subscriberCounts.get(locationId) ?? 0) + 1)
    void extractVideoPosterDataUrl(locationId).then((url) => {
      if (!cancelled && url) {
        setPosterUrl(url)
      }
    })
    return () => {
      cancelled = true
      const next = (subscriberCounts.get(locationId) ?? 1) - 1
      if (next <= 0) subscriberCounts.delete(locationId)
      else subscriberCounts.set(locationId, next)
    }
  }, [locationId])

  return (
    <div
      className={`video-thumb-frame${className ? ` ${className}` : ''}`}
      data-testid={`video-thumbnail-${locationId}`}
    >
      {posterUrl ? (
        <img
          src={posterUrl}
          alt={fileName}
          className="video-thumb-img"
          loading="lazy"
          draggable={false}
        />
      ) : (
        <div className="video-thumb-fallback" aria-hidden="true">
          <Film size={28} />
        </div>
      )}
      <span className="video-thumb-play-overlay" aria-hidden="true">
        <Play size={18} fill="currentColor" />
      </span>
      <span className="video-thumb-duration-badge">{durationLabel ?? 'Video'}</span>
    </div>
  )
}
