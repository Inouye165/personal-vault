import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Maximize2 } from 'lucide-react'
import type { LifeStoryPhotoDto } from '../../../../shared/validation/people-ipc-schemas'

export interface ThenAndNowViewProps {
  readonly displayName: string
  readonly datedPhotos: readonly LifeStoryPhotoDto[]
  readonly defaultThenId: number | null
  readonly defaultNowId: number | null
  readonly onOpenPhoto: (fileLocationId: number) => void
}

function formatDateHeading(photo: LifeStoryPhotoDto): string {
  const datePart = photo.captureDateDisplay ?? photo.captureDate ?? 'Date unknown'
  return photo.ageLabel ? `${datePart} · ${photo.ageLabel}` : datePart
}

function CompareImage({ photo, alt }: { readonly photo: LifeStoryPhotoDto; readonly alt: string }) {
  const [state, setState] = useState<{
    photoId: number
    src: string | null
    failed: boolean
  }>({ photoId: -1, src: null, failed: false })

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        if (window.api?.getOriginalPhoto) {
          const orig = await window.api.getOriginalPhoto({ locationId: photo.fileLocationId })
          if (!cancelled && orig?.status === 'ready' && orig.dataUrl) {
            setState({ photoId: photo.fileLocationId, src: orig.dataUrl, failed: false })
            return
          }
        }
        if (window.api?.getThumbnail) {
          const thumb = await window.api.getThumbnail({
            locationId: photo.fileLocationId,
            expectedByteSize: photo.byteSize,
            expectedMtimeMs: photo.mtimeMs
          })
          if (!cancelled && thumb?.status === 'ready' && thumb.dataUrl) {
            setState({ photoId: photo.fileLocationId, src: thumb.dataUrl, failed: false })
            return
          }
        }
        if (!cancelled) setState({ photoId: photo.fileLocationId, src: null, failed: true })
      } catch {
        if (!cancelled) setState({ photoId: photo.fileLocationId, src: null, failed: true })
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [photo.fileLocationId, photo.byteSize, photo.mtimeMs])

  const isCurrent = state.photoId === photo.fileLocationId
  const failed = isCurrent && state.failed
  const src = isCurrent ? state.src : null

  if (failed) {
    return (
      <div className="then-now-fallback" role="img" aria-label={alt}>
        <span>Photo preview unavailable</span>
      </div>
    )
  }
  if (!src) {
    return <div className="then-now-loading" aria-busy="true" aria-label="Loading photo" />
  }
  return <img src={src} alt={alt} className="then-now-img" />
}

/**
 * Side-by-side Then & Now comparison preserving original proportions with
 * zero stretching or forced cropping. Supports adjacent stepping and
 * opening either photo in the full viewer.
 */
export function ThenAndNowView({
  displayName,
  datedPhotos,
  defaultThenId,
  defaultNowId,
  onOpenPhoto
}: ThenAndNowViewProps) {
  const initialLeft = Math.max(
    0,
    datedPhotos.findIndex((p) => p.fileLocationId === defaultThenId)
  )
  const initialRightRaw = datedPhotos.findIndex((p) => p.fileLocationId === defaultNowId)
  const initialRight = initialRightRaw >= 0 ? initialRightRaw : Math.max(0, datedPhotos.length - 1)

  const [leftIdx, setLeftIdx] = useState(initialLeft)
  const [rightIdx, setRightIdx] = useState(initialRight)

  if (datedPhotos.length === 0) {
    return (
      <div className="life-story-empty" data-testid="then-now-empty">
        <p>Add dated photos of {displayName} to compare Then &amp; Now.</p>
      </div>
    )
  }

  if (datedPhotos.length === 1) {
    const only = datedPhotos[0]!
    return (
      <div className="life-story-empty" data-testid="then-now-single">
        <p>
          Only one dated photo of {displayName} is available so far. Add more dated photos to
          compare side by side.
        </p>
        <div className="then-now-single-card">
          <CompareImage photo={only} alt={`${displayName} on ${formatDateHeading(only)}`} />
          <div className="then-now-caption">
            <strong>{formatDateHeading(only)}</strong>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => onOpenPhoto(only.fileLocationId)}
            >
              <Maximize2 size={12} aria-hidden="true" /> Open full size
            </button>
          </div>
        </div>
      </div>
    )
  }

  const safeLeft = Math.min(Math.max(0, leftIdx), datedPhotos.length - 1)
  const safeRight = Math.min(Math.max(0, rightIdx), datedPhotos.length - 1)
  const leftPhoto = datedPhotos[safeLeft]!
  const rightPhoto = datedPhotos[safeRight]!

  const spanText = (() => {
    const d1 = leftPhoto.captureDate
    const d2 = rightPhoto.captureDate
    if (!d1 || !d2) return null
    const diffDays = Math.abs(
      Math.round((Date.parse(`${d2}T00:00:00Z`) - Date.parse(`${d1}T00:00:00Z`)) / 86_400_000)
    )
    if (diffDays === 0) return 'Same day'
    if (diffDays < 30) return `${diffDays} day${diffDays === 1 ? '' : 's'} apart`
    const years = Math.floor(diffDays / 365.2425)
    const months = Math.round((diffDays - years * 365.2425) / 30.4375)
    if (years === 0) return `${Math.max(1, months)} month${months === 1 ? '' : 's'} apart`
    if (months === 0 || months === 12) {
      const y = months === 12 ? years + 1 : years
      return `${y} year${y === 1 ? '' : 's'} apart`
    }
    return `${years} year${years === 1 ? '' : 's'}, ${months} month${months === 1 ? '' : 's'} apart`
  })()

  return (
    <div className="then-now-panel" data-testid="then-now-view">
      <div className="then-now-header">
        <div>
          <h3>Then &amp; Now</h3>
          {spanText && (
            <p className="sub-text" data-testid="then-now-span">
              {spanText}
            </p>
          )}
        </div>
      </div>

      <div className="then-now-grid">
        {(
          [
            {
              side: 'then',
              label: 'Then',
              idx: safeLeft,
              photo: leftPhoto,
              setIdx: setLeftIdx
            },
            {
              side: 'now',
              label: 'Now',
              idx: safeRight,
              photo: rightPhoto,
              setIdx: setRightIdx
            }
          ] as const
        ).map(({ side, label, idx, photo, setIdx }) => (
          <div key={side} className="then-now-card" data-testid={`then-now-${side}-card`}>
            <div className="then-now-card-bar">
              <span className="then-now-badge">{label}</span>
              <select
                aria-label={`Choose ${label} photo`}
                data-testid={`then-now-${side}-select`}
                value={idx}
                onChange={(e) => setIdx(Number(e.target.value))}
              >
                {datedPhotos.map((p, i) => (
                  <option key={p.fileLocationId} value={i}>
                    {formatDateHeading(p)}
                  </option>
                ))}
              </select>
            </div>

            <div className="then-now-stage">
              <CompareImage
                photo={photo}
                alt={`${displayName} ${label}: ${formatDateHeading(photo)}`}
              />
            </div>

            <div className="then-now-caption">
              <div>
                <strong>{formatDateHeading(photo)}</strong>
                {photo.lifeStage && <span className="life-story-pill">{photo.lifeStage}</span>}
              </div>
              <div className="then-now-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  aria-label={`Previous ${label} photo`}
                  disabled={idx <= 0}
                  onClick={() => setIdx(Math.max(0, idx - 1))}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  aria-label={`Next ${label} photo`}
                  disabled={idx >= datedPhotos.length - 1}
                  onClick={() => setIdx(Math.min(datedPhotos.length - 1, idx + 1))}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  data-testid={`then-now-${side}-open-btn`}
                  onClick={() => onOpenPhoto(photo.fileLocationId)}
                >
                  <Maximize2 size={12} aria-hidden="true" />
                  <span>Open</span>
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
