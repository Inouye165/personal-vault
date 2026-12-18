import { useEffect, useState, type ReactElement } from 'react'
import { Heart, User } from 'lucide-react'
import type {
  IdentityKind,
  IdentityPhotoItemDto
} from '../../../../shared/validation/people-ipc-schemas'

export function PortraitCropImage({
  fileLocationId,
  bbox,
  alt,
  fallbackLabel,
  kind,
  sizePx = 180
}: {
  readonly fileLocationId: number | null
  readonly bbox: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  } | null
  readonly alt: string
  readonly fallbackLabel: string
  readonly kind: IdentityKind
  readonly sizePx?: number
}): ReactElement {
  const [loaded, setLoaded] = useState<{
    readonly key: string
    readonly url: string | null
  } | null>(null)
  const key =
    fileLocationId && bbox
      ? `${fileLocationId}:${bbox.x.toFixed(4)}:${bbox.y.toFixed(4)}:${bbox.w.toFixed(4)}:${bbox.h.toFixed(4)}:${sizePx}`
      : ''

  useEffect(() => {
    let cancelled = false
    if (!fileLocationId || !bbox || !window.api?.getIdentityPortrait) {
      return
    }
    void window.api
      .getIdentityPortrait({ fileLocationId, bbox, sizePx })
      .then((res) => {
        if (cancelled) return
        setLoaded({ key, url: res.status === 'ok' ? res.dataUrl : null })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key, url: null })
      })
    return () => {
      cancelled = true
    }
  }, [key, fileLocationId, bbox, sizePx])

  const dataUrl = loaded?.key === key ? loaded.url : null

  if (dataUrl) {
    return <img src={dataUrl} alt={alt} className="people-portrait-img" draggable={false} />
  }
  const initial = fallbackLabel.trim().charAt(0).toUpperCase() || '?'
  return (
    <div className="people-portrait-fallback" aria-hidden="true">
      {kind === 'pet' ? (
        <Heart size={24} />
      ) : fallbackLabel && fallbackLabel !== '?' ? (
        <span>{initial}</span>
      ) : (
        <User size={24} />
      )}
    </div>
  )
}

export function PhotoThumbnailImg({
  photo,
  alt
}: {
  readonly photo: Pick<IdentityPhotoItemDto, 'fileLocationId' | 'byteSize' | 'filesystemMtimeMs'>
  readonly alt: string
}): ReactElement {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!window.api?.getThumbnail) return
    void window.api
      .getThumbnail({
        locationId: photo.fileLocationId,
        expectedByteSize: photo.byteSize,
        expectedMtimeMs: photo.filesystemMtimeMs
      })
      .then((res) => {
        if (!cancelled && res.status === 'ready') {
          setSrc(res.dataUrl)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [photo.fileLocationId, photo.byteSize, photo.filesystemMtimeMs])

  if (src) {
    return (
      <img src={src} alt={alt} className="people-photo-thumb" loading="lazy" draggable={false} />
    )
  }
  return <div className="people-photo-thumb-placeholder" aria-hidden="true" />
}
