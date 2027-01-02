import { VideoRecoverySection } from './VideoRecoverySection'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type WheelEvent as ReactWheelEvent
} from 'react'
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Film,
  Heart,
  Info,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Search,
  Tag,
  Users,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { usePeopleDisplayPreferences } from '../hooks/usePeopleDisplayPreferences'
import { describeProcessingFileError, sanitizeDiagnosticDetail } from '../utils/processing-errors'
import type {
  OpenInDefaultPlayerResponse,
  OriginalPhotoResult,
  PhotoItem,
  VideoContainerDto,
  VideoPlaybackResult
} from '../../../shared/validation/ipc-schemas'
import type {
  IdentityObservationDto,
  IdentitySummaryDto
} from '../../../shared/validation/people-ipc-schemas'
import {
  clientPointToNormalized,
  computeFitFrameSize,
  normalizeDragRect,
  type NormalizedViewerBbox
} from '../utils/viewer-boxes'
import { DuplicateNameDialog } from './people/DuplicateNameDialog'
import { lookupDuplicateNamedIdentity } from './people/people-utils'

export function formatMediaDuration(durationMs: number | null | undefined): string | null {
  if (
    durationMs === null ||
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return null
  }
  return formatSeconds(Math.round(durationMs / 1000))
}

export function formatSeconds(totalSecondsInput: number): string {
  if (!Number.isFinite(totalSecondsInput) || totalSecondsInput < 0) {
    return '0:00'
  }
  const totalSeconds = Math.floor(totalSecondsInput)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function formatContainerLabel(container: VideoContainerDto | null | undefined): string {
  switch (container) {
    case 'quicktime':
      return 'QuickTime (MOV)'
    case 'mp4':
      return 'MP4'
    case 'webm':
      return 'WebM'
    default:
      return 'Video'
  }
}

export function hasMismatchedVideoExtension(
  item: Pick<PhotoItem, 'mediaKind' | 'extension' | 'videoContainer'>
): boolean {
  if (item.mediaKind !== 'video' || !item.videoContainer) return false
  const ext = item.extension.toLowerCase()
  const videoExtensions = new Set(['.mp4', '.mov', '.m4v', '.webm'])
  return !videoExtensions.has(ext)
}

function buildUnsupportedVideoMessage(
  container: VideoContainerDto | null | undefined,
  videoCodec: string | null | undefined
): string {
  const codecLower = (videoCodec ?? '').toLowerCase()
  if (codecLower === 'hevc' || codecLower === 'hvc1' || codecLower === 'hev1') {
    return 'This video uses HEVC (H.265) encoding, which the packaged Windows player cannot decode in-app without platform HEVC codec support. You can open a read-only copy in your default Windows media player instead.'
  }
  return `The in-app player could not decode this ${formatContainerLabel(container)} video${videoCodec ? ` (${videoCodec})` : ''}. You can try opening it in your system default media player instead.`
}

const MIN_ZOOM_SCALE = 0.1
const MAX_ZOOM_SCALE = 8
const ZOOM_STEP_FACTOR = 1.25

function clampZoom(scale: number): number {
  return Math.min(MAX_ZOOM_SCALE, Math.max(MIN_ZOOM_SCALE, scale))
}

export interface MediaViewerModalProps {
  readonly open: boolean
  readonly items: readonly PhotoItem[]
  readonly getItemAtIndex: (index: number) => PhotoItem | undefined
  readonly totalCount: number
  readonly currentIndex: number | null
  readonly onNavigate: (nextIndex: number) => void
  readonly onClose: () => void
  readonly onOpenDetails: (item: PhotoItem) => void
  readonly onFindSimilar?: (item: PhotoItem) => void
  readonly onSelectIdentity?: (identityId: string) => void
  readonly initialSeekMs?: number | null
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: (itemId: number, isFavorite: boolean) => void
  readonly ensureRangeLoaded?: (startIndex: number, endIndex: number) => void
  readonly restoreFocusTo?: () => HTMLElement | null
}

interface MediaViewerItemContentProps {
  readonly item: PhotoItem
  readonly currentIndex: number
  readonly totalCount: number
  readonly hasPrev: boolean
  readonly hasNext: boolean
  readonly onNavigatePrev: () => void
  readonly onNavigateNext: () => void
  readonly onClose: () => void
  readonly onOpenDetails: (item: PhotoItem) => void
  readonly onFindSimilar?: (item: PhotoItem) => void
  readonly onSelectIdentity?: (identityId: string) => void
  readonly initialSeekMs?: number | null
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: (itemId: number, isFavorite: boolean) => void
  readonly onNestedDialogChange?: (isOpen: boolean) => void
}

function MediaViewerItemContent({
  item,
  currentIndex,
  totalCount,
  hasPrev,
  hasNext,
  onNavigatePrev,
  onNavigateNext,
  onClose,
  onOpenDetails,
  onFindSimilar,
  onSelectIdentity,
  initialSeekMs,
  onPeopleUpdated,
  onFavoriteUpdated,
  onNestedDialogChange
}: MediaViewerItemContentProps): ReactElement {
  const isVideo = item.mediaKind === 'video'
  const appliedInitialSeekRef = useRef(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const videoContainerRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const derivedTokensRef = useRef<Set<string>>(new Set())
  const itemActiveRef = useRef(true)
  const dragRef = useRef<{
    active: boolean
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)
  const boxDragRef = useRef<{
    active: boolean
    startNorm: { readonly x: number; readonly y: number }
  } | null>(null)

  const hasOriginalPhotoApi = Boolean(window.api?.getOriginalPhoto)
  const hasVideoPlaybackApi = Boolean(window.api?.prepareVideoPlayback)

  // Photo state (initialized cleanly per keyed item)
  const [photoLoading, setPhotoLoading] = useState(!isVideo && hasOriginalPhotoApi)
  const [photoResult, setPhotoResult] = useState<OriginalPhotoResult | null>(null)
  const [photoError, setPhotoError] = useState<string | null>(
    !isVideo && !hasOriginalPhotoApi ? 'Original photograph viewer API is unavailable.' : null
  )
  const [photoErrorRaw, setPhotoErrorRaw] = useState<string | null>(null)
  const [photoErrorStatus, setPhotoErrorStatus] = useState<
    'missing' | 'unsupported' | 'corrupt' | 'error' | null
  >(null)
  const [photoRetryCount, setPhotoRetryCount] = useState(0)
  const [zoomMode, setZoomMode] = useState<'fit' | 'zoom'>('fit')
  const [zoomScale, setZoomScale] = useState<number>(1)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [isDragging, setIsDragging] = useState(false)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  })

  // People & Pets display preferences (independent name & box visibility, persisted across restarts)
  const {
    showRecognizedNames,
    toggleShowRecognizedNames,
    showFaceBoxes,
    setShowFaceBoxes,
    toggleShowFaceBoxes
  } = usePeopleDisplayPreferences()
  // Manual tagging & overlay state
  const [isTaggingMode, setIsTaggingMode] = useState(false)
  const [photoObservations, setPhotoObservations] = useState<readonly IdentityObservationDto[]>([])
  const [knownIdentities, setKnownIdentities] = useState<readonly IdentitySummaryDto[]>([])
  const [draftBox, setDraftBox] = useState<NormalizedViewerBbox | null>(null)
  const [pendingManualBox, setPendingManualBox] = useState<NormalizedViewerBbox | null>(null)
  const [manualSpecies, setManualSpecies] = useState('human')
  const [manualSelectedIdentityId, setManualSelectedIdentityId] = useState('')
  const [manualNewName, setManualNewName] = useState('')
  const [activeObs, setActiveObs] = useState<IdentityObservationDto | null>(null)
  const [activeObsNameInput, setActiveObsNameInput] = useState('')
  const [activeObsReassignId, setActiveObsReassignId] = useState('')
  const [tagBusy, setTagBusy] = useState(false)
  const [tagError, setTagError] = useState<string | null>(null)
  const [tagFeedback, setTagFeedback] = useState<string | null>(null)
  const [isFavoriteLocal, setIsFavoriteLocal] = useState(Boolean(item.isFavorite))
  const [favoriteBusy, setFavoriteBusy] = useState(false)
  const [pendingDuplicate, setPendingDuplicate] = useState<{
    readonly proposedName: string
    readonly sourceIdentity: IdentitySummaryDto
    readonly existingIdentity: IdentitySummaryDto
    readonly onCombine: () => Promise<void>
    readonly onKeepSeparate: () => Promise<void>
  } | null>(null)

  useEffect(() => {
    onNestedDialogChange?.(Boolean(pendingDuplicate))
    return () => {
      onNestedDialogChange?.(false)
    }
  }, [pendingDuplicate, onNestedDialogChange])

  // Video state (initialized cleanly per keyed item)
  const [videoLoading, setVideoLoading] = useState(isVideo && hasVideoPlaybackApi)
  const [videoResult, setVideoResult] = useState<VideoPlaybackResult | null>(null)
  const [originalVideoResult, setOriginalVideoResult] = useState<VideoPlaybackResult | null>(null)
  const [playingDerived, setPlayingDerived] = useState(false)
  const [videoError, setVideoError] = useState<string | null>(
    isVideo && !hasVideoPlaybackApi ? 'Video playback API is unavailable.' : null
  )
  const [runtimeVideoFailure, setRuntimeVideoFailure] = useState<string | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTimeSec, setCurrentTimeSec] = useState(0)
  const [durationSec, setDurationSec] = useState(
    item.videoDurationMs !== null && item.videoDurationMs !== undefined
      ? item.videoDurationMs / 1000
      : 0
  )
  const [volume, setVolume] = useState(1)
  const [isMuted, setIsMuted] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [defaultPlayerBusy, setDefaultPlayerBusy] = useState(false)
  const [defaultPlayerFeedback, setDefaultPlayerFeedback] =
    useState<OpenInDefaultPlayerResponse | null>(null)

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement))
    }
    document.addEventListener('fullscreenchange', handleFsChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange)
    }
  }, [])

  // Track stage content-box size for accurate Fit scale & overlay calculation
  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const rect = el.getBoundingClientRect()
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
      const padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 0
      const padY = cs ? (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) : 0
      setStageSize({
        width: Math.max(0, rect.width - padX),
        height: Math.max(0, rect.height - padY)
      })
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  // Fetch original photograph or prepare video playback token cleanly
  useEffect(() => {
    let cancelled = false
    let issuedToken: string | null = null
    itemActiveRef.current = true
    const derivedTokens = derivedTokensRef.current

    if (isVideo) {
      if (window.api?.prepareVideoPlayback) {
        void window.api
          .prepareVideoPlayback({ locationId: item.id })
          .then((res) => {
            if (cancelled) {
              if (res.status === 'ready') {
                void window.api?.revokeVideoPlaybackToken?.({ token: res.token })
              }
              return
            }
            setVideoLoading(false)
            setVideoResult(res)
            if (res.status === 'ready') {
              issuedToken = res.token
              if (res.durationMs !== null) {
                setDurationSec(res.durationMs / 1000)
              }
            } else {
              setVideoError(res.reason)
            }
          })
          .catch((err: unknown) => {
            if (cancelled) return
            setVideoLoading(false)
            setVideoError(err instanceof Error ? err.message : 'Failed to prepare video playback')
          })
      }
    } else if (window.api?.getOriginalPhoto) {
      void window.api
        .getOriginalPhoto({ locationId: item.id })
        .then((res) => {
          if (cancelled) return
          setPhotoLoading(false)
          setPhotoResult(res)
          if (res.status !== 'ready') {
            setPhotoErrorStatus(res.status)
            setPhotoErrorRaw(res.reason)
            const rawLower = res.reason.toLowerCase()
            const looksTechnicalDecoderError =
              /vips|libpng|libheif|huffman|premature end|corrupt jpeg|input buffer|heic pixel|worker|invoke remote|enoent|eacces|eperm/.test(
                rawLower
              )
            if (res.status === 'missing') {
              setPhotoError(res.reason)
            } else if (res.status === 'unsupported') {
              const code = 'UNSUPPORTED_FORMAT'
              setPhotoError(
                `${describeProcessingFileError(code, res.reason)} Your original file is safe and unchanged.`
              )
            } else if (res.status === 'corrupt' || looksTechnicalDecoderError) {
              const code = res.status === 'corrupt' ? 'CORRUPT_IMAGE' : 'DECODE_FAILED'
              setPhotoError(
                `${describeProcessingFileError(code, res.reason)} Your original file is safe and unchanged.`
              )
            } else {
              setPhotoError(`${res.reason} Your original file is safe and unchanged.`)
            }
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return
          setPhotoLoading(false)
          const raw = err instanceof Error ? err.message : 'Failed to load full photograph'
          setPhotoErrorStatus('error')
          setPhotoErrorRaw(raw)
          setPhotoError(
            `${describeProcessingFileError('DECODE_FAILED', raw)} Your original file is safe and unchanged.`
          )
        })
    }

    return () => {
      cancelled = true
      itemActiveRef.current = false
      if (issuedToken) {
        void window.api?.revokeVideoPlaybackToken?.({ token: issuedToken })
      }
      if (derivedTokens.size > 0) {
        for (const token of derivedTokens) {
          void window.api?.revokeVideoPlaybackToken?.({ token })
        }
        derivedTokens.clear()
      }
    }
  }, [item.id, isVideo, photoRetryCount])

  // Ensure mounted <video> stops and detaches its pv-media:// range stream on unmount or item switch
  const activeVideoStreamUrl =
    !videoLoading && !runtimeVideoFailure && videoResult?.status === 'ready'
      ? videoResult.streamUrl
      : null
  useEffect(() => {
    const el = videoRef.current
    if (!activeVideoStreamUrl || !el) return
    return () => {
      try {
        el.pause()
        el.removeAttribute('src')
        el.load()
      } catch {
        // ignore media element teardown errors
      }
    }
  }, [activeVideoStreamUrl])

  // Load People & Pets observations and known identities for photo items
  const reloadPeopleData = useCallback(async () => {
    if (isVideo || !window.api?.getPhotoObservations) return
    try {
      const [obsRes, idRes] = await Promise.all([
        window.api.getPhotoObservations(item.id),
        window.api.listIdentities
          ? window.api.listIdentities({ includeHidden: false, limit: 200 })
          : Promise.resolve({
              items: [],
              totalCount: 0,
              counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
            })
      ])
      setPhotoObservations(obsRes.observations)
      setKnownIdentities(idRes.items)
    } catch {
      // Keep photo viewing clean if observations fail to load
    }
  }, [isVideo, item.id])

  useEffect(() => {
    let cancelled = false
    if (isVideo || !window.api?.getPhotoObservations) return
    Promise.all([
      window.api.getPhotoObservations(item.id),
      window.api.listIdentities
        ? window.api.listIdentities({ includeHidden: false, limit: 200 })
        : Promise.resolve({
            items: [],
            totalCount: 0,
            counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
          })
    ])
      .then(([obsRes, idRes]) => {
        if (cancelled) return
        setPhotoObservations(obsRes.observations)
        setKnownIdentities(idRes.items)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [isVideo, item.id])

  const readyPhoto = photoResult?.status === 'ready' ? photoResult : null
  const fitRatio =
    readyPhoto && stageSize.width > 0 && stageSize.height > 0
      ? Math.min(stageSize.width / readyPhoto.width, stageSize.height / readyPhoto.height, 1)
      : 1

  const setFitView = useCallback(() => {
    setZoomMode('fit')
    setZoomScale(1)
    setPan({ x: 0, y: 0 })
  }, [])

  const setActualSizeView = useCallback(() => {
    setZoomMode('zoom')
    setZoomScale(1)
    setPan({ x: 0, y: 0 })
  }, [])

  const handleZoomIn = useCallback(() => {
    setZoomMode('zoom')
    setZoomScale((prev) => {
      const base = zoomMode === 'fit' ? fitRatio : prev
      return clampZoom(base * ZOOM_STEP_FACTOR)
    })
  }, [zoomMode, fitRatio])

  const handleZoomOut = useCallback(() => {
    setZoomMode('zoom')
    setZoomScale((prev) => {
      const base = zoomMode === 'fit' ? fitRatio : prev
      return clampZoom(base / ZOOM_STEP_FACTOR)
    })
  }, [zoomMode, fitRatio])

  const handleStageWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (isVideo || !readyPhoto) return
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
      const base = zoomMode === 'fit' ? fitRatio : zoomScale
      setZoomMode('zoom')
      setZoomScale(clampZoom(base * factor))
    },
    [isVideo, readyPhoto, zoomMode, fitRatio, zoomScale]
  )

  const handleStageDoubleClick = useCallback(() => {
    if (isVideo || !readyPhoto) return
    if (zoomMode === 'fit') {
      setActualSizeView()
    } else {
      setFitView()
    }
  }, [isVideo, readyPhoto, zoomMode, setActualSizeView, setFitView])

  const handleMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (isVideo || e.button !== 0) return
      if (isTaggingMode && readyPhoto && frameRef.current) {
        e.preventDefault()
        const rect = frameRef.current.getBoundingClientRect()
        const startNorm = clientPointToNormalized(e.clientX, e.clientY, rect)
        boxDragRef.current = { active: true, startNorm }
        setDraftBox({ x: startNorm.x, y: startNorm.y, w: 0, h: 0 })
        setPendingManualBox(null)
        setActiveObs(null)
        return
      }
      if (zoomMode !== 'zoom') return
      e.preventDefault()
      dragRef.current = {
        active: true,
        startX: e.clientX,
        startY: e.clientY,
        originX: pan.x,
        originY: pan.y
      }
      setIsDragging(true)
    },
    [isVideo, isTaggingMode, readyPhoto, zoomMode, pan.x, pan.y]
  )

  const handleMouseMove = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (boxDragRef.current?.active && frameRef.current) {
        const rect = frameRef.current.getBoundingClientRect()
        const currentNorm = clientPointToNormalized(e.clientX, e.clientY, rect)
        setDraftBox(normalizeDragRect(boxDragRef.current.startNorm, currentNorm))
        return
      }
      const drag = dragRef.current
      if (!drag?.active) return
      const dx = e.clientX - drag.startX
      const dy = e.clientY - drag.startY
      const maxX = readyPhoto ? Math.max(240, readyPhoto.width * zoomScale) : 600
      const maxY = readyPhoto ? Math.max(240, readyPhoto.height * zoomScale) : 600
      setPan({
        x: Math.max(-maxX, Math.min(maxX, drag.originX + dx)),
        y: Math.max(-maxY, Math.min(maxY, drag.originY + dy))
      })
    },
    [readyPhoto, zoomScale]
  )

  const handleMouseEnd = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (boxDragRef.current?.active) {
        const startNorm = boxDragRef.current.startNorm
        boxDragRef.current = null
        let box = draftBox
        if (frameRef.current) {
          const endNorm = clientPointToNormalized(
            e.clientX,
            e.clientY,
            frameRef.current.getBoundingClientRect()
          )
          box = normalizeDragRect(startNorm, endNorm)
        }
        setDraftBox(null)
        if (box && box.w >= 0.015 && box.h >= 0.015) {
          setPendingManualBox(box)
          setShowFaceBoxes(true)
        }
        return
      }
      if (!dragRef.current?.active) return
      dragRef.current = null
      setIsDragging(false)
    },
    [draftBox, setShowFaceBoxes]
  )

  const finishSaveManualObservation = useCallback(
    async (opts: { readonly overrideIdentityId?: string }) => {
      if (!pendingManualBox || !window.api?.createManualObservation) return
      setTagBusy(true)
      setTagError(null)
      setTagFeedback(null)
      try {
        const subjectKind = manualSpecies === 'human' ? 'human_face' : 'pet'
        const newNameTrimmed = manualNewName.trim()
        const targetId = opts.overrideIdentityId ?? (manualSelectedIdentityId || undefined)
        const res = await window.api.createManualObservation({
          fileLocationId: item.id,
          subjectKind,
          species: manualSpecies,
          bbox: pendingManualBox,
          identityId: targetId,
          newIdentity:
            !targetId && newNameTrimmed
              ? {
                  kind: manualSpecies === 'human' ? 'person' : 'pet',
                  species: manualSpecies,
                  displayName: newNameTrimmed
                }
              : undefined
        })
        if (!res.success) {
          setTagError(res.error ?? 'Could not save tag.')
          return
        }
        setPendingManualBox(null)
        setManualSelectedIdentityId('')
        setManualNewName('')
        setIsTaggingMode(false)
        setShowFaceBoxes(true)
        setTagFeedback(newNameTrimmed ? `Saved ${newNameTrimmed} tag.` : 'Saved tag on photo.')
        await reloadPeopleData()
        onPeopleUpdated?.()
      } catch (err: unknown) {
        setTagError(err instanceof Error ? err.message : 'Could not save tag.')
      } finally {
        setTagBusy(false)
      }
    },
    [
      pendingManualBox,
      manualSpecies,
      manualSelectedIdentityId,
      manualNewName,
      item.id,
      reloadPeopleData,
      onPeopleUpdated,
      setShowFaceBoxes
    ]
  )

  const handleSaveManualObservation = useCallback(async () => {
    if (!pendingManualBox || !window.api?.createManualObservation) return
    const newNameTrimmed = manualNewName.trim().replace(/\s+/g, ' ')
    if (!manualSelectedIdentityId && newNameTrimmed) {
      const targetKind = manualSpecies === 'human' ? 'person' : 'pet'
      const dup = await lookupDuplicateNamedIdentity(
        knownIdentities,
        newNameTrimmed,
        '',
        targetKind
      )
      if (dup) {
        setPendingDuplicate({
          proposedName: newNameTrimmed,
          sourceIdentity: {
            ...dup,
            id: 'new-manual-tag',
            kind: targetKind,
            species: manualSpecies,
            displayName: newNameTrimmed,
            isNamed: true,
            photoCount: 1,
            confirmedCount: 1,
            needsReviewCount: 0,
            preferredFileLocationId: item.id,
            preferredBbox: pendingManualBox,
            preferredObservationId: null
          },
          existingIdentity: dup,
          onCombine: async () => {
            setPendingDuplicate(null)
            await finishSaveManualObservation({ overrideIdentityId: dup.id })
          },
          onKeepSeparate: async () => {
            setPendingDuplicate(null)
            await finishSaveManualObservation({})
          }
        })
        return
      }
    }
    await finishSaveManualObservation({})
  }, [
    pendingManualBox,
    manualSelectedIdentityId,
    manualNewName,
    manualSpecies,
    knownIdentities,
    item.id,
    finishSaveManualObservation
  ])

  const handleAssignActiveObs = useCallback(
    async (action: 'confirm' | 'reject' | 'reassign' | 'unassign', identityId?: string | null) => {
      if (!activeObs || !window.api?.assignObservation) return
      setTagBusy(true)
      setTagError(null)
      setTagFeedback(null)
      try {
        const res = await window.api.assignObservation({
          observationId: activeObs.id,
          action,
          identityId:
            action === 'unassign'
              ? null
              : identityId !== undefined
                ? identityId
                : (activeObs.identityId ?? activeObs.suggestedIdentityId)
        })
        if (!res.success) {
          setTagError(res.error ?? 'Could not update identification.')
          return
        }
        setActiveObs(null)
        setActiveObsNameInput('')
        setActiveObsReassignId('')
        setTagFeedback(
          action === 'unassign'
            ? 'Identification removed from this photo.'
            : 'Saved identification change.'
        )
        await reloadPeopleData()
        onPeopleUpdated?.()
      } catch (err: unknown) {
        setTagError(err instanceof Error ? err.message : 'Could not update identification.')
      } finally {
        setTagBusy(false)
      }
    },
    [activeObs, reloadPeopleData, onPeopleUpdated]
  )

  const handleSaveActiveObsName = useCallback(async () => {
    if (!activeObs) return
    const cleanName = activeObsNameInput.trim().replace(/\s+/g, ' ')
    if (!cleanName) return

    const obsKind = activeObs.subjectKind === 'human_face' ? 'person' : 'pet'
    let currentIdentity = activeObs.identityId
      ? knownIdentities.find((k) => k.id === activeObs.identityId)
      : undefined
    // Avoid splitting an unnamed cluster into 1 photo when the identity lies outside the top 200.
    if (!currentIdentity && activeObs.identityId && window.api?.getIdentityDetail) {
      try {
        currentIdentity =
          (await window.api.getIdentityDetail(activeObs.identityId))?.identity ?? undefined
      } catch {
        currentIdentity = undefined
      }
    }
    const isUnnamedCurrent = Boolean(currentIdentity && !currentIdentity.isNamed)

    const dup = await lookupDuplicateNamedIdentity(
      knownIdentities,
      cleanName,
      activeObs.identityId ?? '',
      obsKind
    )

    const applyKeepSeparate = async () => {
      setTagBusy(true)
      setTagError(null)
      setTagFeedback(null)
      try {
        // Preserve commit 9750c8b: name existing unnamed identity in-place rather than detaching its photos
        if (isUnnamedCurrent && currentIdentity && window.api?.updateIdentity) {
          const res = await window.api.updateIdentity({
            identityId: currentIdentity.id,
            displayName: cleanName
          })
          if (!res.success) {
            setTagError(res.error ?? 'Could not save name.')
            return
          }
        } else if (window.api?.assignObservation) {
          const res = await window.api.assignObservation({
            observationId: activeObs.id,
            action: 'reassign',
            newIdentity: {
              kind: obsKind,
              species: activeObs.species,
              displayName: cleanName
            }
          })
          if (!res.success) {
            setTagError(res.error ?? 'Could not save name.')
            return
          }
        }
        setActiveObs(null)
        setActiveObsNameInput('')
        setTagFeedback(`Saved name "${cleanName}".`)
        await reloadPeopleData()
        onPeopleUpdated?.()
      } catch (err: unknown) {
        setTagError(err instanceof Error ? err.message : 'Could not save name.')
      } finally {
        setTagBusy(false)
      }
    }

    if (dup) {
      setPendingDuplicate({
        proposedName: cleanName,
        sourceIdentity: currentIdentity ?? {
          ...dup,
          id: activeObs.identityId ?? `obs-${activeObs.id}`,
          kind: obsKind,
          species: activeObs.species,
          displayName: cleanName,
          isNamed: true,
          photoCount: 1,
          confirmedCount: 1,
          needsReviewCount: 0,
          preferredFileLocationId: item.id,
          preferredBbox: activeObs.bbox,
          preferredObservationId: activeObs.id
        },
        existingIdentity: dup,
        onCombine: async () => {
          setPendingDuplicate(null)
          await handleAssignActiveObs('reassign', dup.id)
        },
        onKeepSeparate: async () => {
          setPendingDuplicate(null)
          await applyKeepSeparate()
        }
      })
      return
    }

    await applyKeepSeparate()
  }, [
    activeObs,
    activeObsNameInput,
    knownIdentities,
    item.id,
    handleAssignActiveObs,
    reloadPeopleData,
    onPeopleUpdated
  ])

  const handleToggleFavorite = useCallback(async () => {
    if (favoriteBusy || typeof window.api?.setPhotoFavorite !== 'function') return
    const next = !isFavoriteLocal
    setFavoriteBusy(true)
    setTagError(null)
    try {
      const res = await window.api.setPhotoFavorite({
        fileLocationId: item.id,
        isFavorite: next
      })
      setIsFavoriteLocal(res.isFavorite)
      setTagFeedback(res.isFavorite ? 'Added to Favorites.' : 'Removed from Favorites.')
      onFavoriteUpdated?.(item.id, res.isFavorite)
    } catch (err: unknown) {
      setTagError(err instanceof Error ? err.message : 'Could not update favorite.')
    } finally {
      setFavoriteBusy(false)
    }
  }, [favoriteBusy, isFavoriteLocal, item.id, onFavoriteUpdated])

  const togglePlayPause = useCallback(() => {
    const videoEl = videoRef.current
    if (!videoEl) return
    if (videoEl.paused) {
      const playPromise = videoEl.play?.()
      if (playPromise && typeof playPromise.catch === 'function') {
        void playPromise.catch((err: unknown) => {
          if (
            typeof err === 'object' &&
            err !== null &&
            'name' in err &&
            (err as { name?: unknown }).name === 'AbortError'
          ) {
            return
          }
          setRuntimeVideoFailure(
            err instanceof Error ? err.message : 'Unable to start video playback inside the app.'
          )
        })
      }
    } else {
      videoEl.pause?.()
    }
  }, [])

  const toggleMute = useCallback(() => {
    const videoEl = videoRef.current
    const nextMuted = !isMuted
    if (videoEl) {
      videoEl.muted = nextMuted
    }
    setIsMuted(nextMuted)
  }, [isMuted])

  const handleVolumeChange = useCallback((nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol))
    const videoEl = videoRef.current
    if (videoEl) {
      videoEl.volume = clamped
      videoEl.muted = clamped === 0
    }
    setVolume(clamped)
    setIsMuted(clamped === 0)
  }, [])

  const handleSeek = useCallback((nextTimeSec: number) => {
    const videoEl = videoRef.current
    if (videoEl && Number.isFinite(nextTimeSec)) {
      videoEl.currentTime = nextTimeSec
    }
    setCurrentTimeSec(nextTimeSec)
  }, [])

  const toggleFullscreen = useCallback(() => {
    const container = videoContainerRef.current
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {})
      return
    }
    if (container && typeof container.requestFullscreen === 'function') {
      void container.requestFullscreen().catch(() => {})
    }
  }, [])

  const handlePlayDerivedVideo = useCallback(
    async (recoveryId: number) => {
      if (!window.api?.prepareDerivedVideoPlayback) return
      setVideoLoading(true)
      setVideoError(null)
      setRuntimeVideoFailure(null)
      try {
        const derivedRes = await window.api.prepareDerivedVideoPlayback(item.id, recoveryId)
        if (!itemActiveRef.current) {
          if (derivedRes.status === 'ready') {
            void window.api?.revokeVideoPlaybackToken?.({ token: derivedRes.token })
          }
          return
        }
        if (derivedRes.status !== 'ready') {
          setVideoError(derivedRes.reason || 'Could not play recovered copy.')
          return
        }
        for (const oldToken of derivedTokensRef.current) {
          if (oldToken !== derivedRes.token) {
            void window.api?.revokeVideoPlaybackToken?.({ token: oldToken })
            derivedTokensRef.current.delete(oldToken)
          }
        }
        derivedTokensRef.current.add(derivedRes.token)
        if (!playingDerived && videoResult) {
          setOriginalVideoResult(videoResult)
        }
        setVideoResult(derivedRes)
        setPlayingDerived(true)
      } catch {
        if (itemActiveRef.current) {
          setVideoError('Could not load the recovered video copy.')
        }
      } finally {
        if (itemActiveRef.current) {
          setVideoLoading(false)
        }
      }
    },
    [item.id, playingDerived, videoResult]
  )

  const handleSwitchBackToOriginal = useCallback(() => {
    setPlayingDerived(false)
    setRuntimeVideoFailure(null)
    if (originalVideoResult) {
      setVideoResult(originalVideoResult)
    }
  }, [originalVideoResult])

  const handleOpenInDefaultPlayer = useCallback(async () => {
    if (!window.api?.openMediaInDefaultPlayer) return
    setDefaultPlayerBusy(true)
    setDefaultPlayerFeedback(null)
    try {
      const res = await window.api.openMediaInDefaultPlayer({ locationId: item.id })
      setDefaultPlayerFeedback(res)
    } catch (err: unknown) {
      setDefaultPlayerFeedback({
        ok: false,
        usedTemporaryCopy: false,
        launchedFileName: null,
        error: err instanceof Error ? err.message : 'Failed to open in default player'
      })
    } finally {
      setDefaultPlayerBusy(false)
    }
  }, [item.id])

  // Keyboard shortcuts inside modal
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const activeEl = document.activeElement
      const isSliderOrInput =
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement

      if (e.key === 'ArrowLeft' && !isSliderOrInput) {
        e.preventDefault()
        onNavigatePrev()
        return
      }
      if (e.key === 'ArrowRight' && !isSliderOrInput) {
        e.preventDefault()
        onNavigateNext()
        return
      }

      if (isVideo) {
        if (
          (e.key === 'k' ||
            e.key === 'K' ||
            (e.key === ' ' &&
              !(activeEl instanceof HTMLButtonElement) &&
              !isSliderOrInput &&
              !(activeEl instanceof HTMLAnchorElement))) &&
          videoResult?.status === 'ready' &&
          !runtimeVideoFailure
        ) {
          e.preventDefault()
          togglePlayPause()
        } else if (e.key === 'm' || e.key === 'M') {
          if (!isSliderOrInput) {
            e.preventDefault()
            toggleMute()
          }
        } else if (e.key === 'f' || e.key === 'F') {
          if (!isSliderOrInput) {
            e.preventDefault()
            toggleFullscreen()
          }
        }
      } else if (readyPhoto && !isSliderOrInput) {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault()
          handleZoomIn()
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault()
          handleZoomOut()
        } else if (e.key === '0') {
          e.preventDefault()
          setFitView()
        } else if (e.key === '1') {
          e.preventDefault()
          setActualSizeView()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [
    isVideo,
    onNavigatePrev,
    onNavigateNext,
    videoResult,
    runtimeVideoFailure,
    togglePlayPause,
    toggleMute,
    toggleFullscreen,
    readyPhoto,
    handleZoomIn,
    handleZoomOut,
    setFitView,
    setActualSizeView
  ])

  const mismatchNotice = hasMismatchedVideoExtension(item)
    ? `Identified from file contents as ${formatContainerLabel(item.videoContainer)} video (${item.extension} extension kept untouched).`
    : null

  const readyVideo = videoResult?.status === 'ready' ? videoResult : null
  const failedVideo = videoResult && videoResult.status !== 'ready' ? videoResult : null
  const effectiveDurationSec =
    durationSec > 0
      ? durationSec
      : readyVideo?.durationMs !== null && readyVideo?.durationMs !== undefined
        ? readyVideo.durationMs / 1000
        : item.videoDurationMs !== null && item.videoDurationMs !== undefined
          ? item.videoDurationMs / 1000
          : 0

  const canOpenDefaultOnFailure = Boolean(
    runtimeVideoFailure || (failedVideo && failedVideo.canOpenInDefaultPlayer)
  )

  return (
    <>
      <div className="original-photo-header media-viewer-header">
        <div className="original-photo-title">
          <strong title={item.fileName}>{item.fileName}</strong>
          {totalCount > 0 && (
            <span className="media-viewer-counter" data-testid="media-viewer-counter">
              {currentIndex + 1} of {totalCount}
            </span>
          )}
          {!isVideo && readyPhoto && (
            <span className="original-photo-dims" data-testid="photos-original-dims">
              {readyPhoto.width} × {readyPhoto.height}
              {readyPhoto.sourceKind === 'cached_preview' ? ' · Cached preview' : ''}
            </span>
          )}
          {isVideo && (
            <span className="original-photo-dims" data-testid="media-viewer-video-dims">
              {formatContainerLabel(readyVideo?.container ?? item.videoContainer)}
              {(readyVideo?.widthPx ?? item.videoWidthPx) &&
              (readyVideo?.heightPx ?? item.videoHeightPx)
                ? ` · ${readyVideo?.widthPx ?? item.videoWidthPx} × ${readyVideo?.heightPx ?? item.videoHeightPx}`
                : ''}
              {(readyVideo?.videoCodec ?? item.videoCodec)
                ? ` · ${String(readyVideo?.videoCodec ?? item.videoCodec).toUpperCase()}`
                : ''}
              {item.videoDurationSource === 'partial_recovery' ? ' · Partial recovered copy' : ''}
            </span>
          )}
        </div>

        <div className="media-viewer-toolbar">
          {!isVideo && (
            <div
              className="media-viewer-zoom-controls"
              role="group"
              aria-label="Photo zoom controls"
            >
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="media-viewer-zoom-out"
                aria-label="Zoom out"
                title="Zoom out (-)"
                disabled={!readyPhoto}
                onClick={handleZoomOut}
              >
                <ZoomOut size={14} aria-hidden="true" />
              </button>
              <span className="media-viewer-zoom-readout" data-testid="media-viewer-zoom-level">
                {zoomMode === 'fit' ? 'Fit' : `${Math.round(zoomScale * 100)}%`}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="media-viewer-zoom-in"
                aria-label="Zoom in"
                title="Zoom in (+)"
                disabled={!readyPhoto}
                onClick={handleZoomIn}
              >
                <ZoomIn size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`btn btn-sm ${zoomMode === 'fit' ? 'btn-primary' : 'btn-secondary'}`}
                data-testid="media-viewer-fit-btn"
                aria-pressed={zoomMode === 'fit'}
                disabled={!readyPhoto}
                onClick={setFitView}
              >
                Fit
              </button>
              <button
                type="button"
                className={`btn btn-sm ${
                  zoomMode === 'zoom' && Math.abs(zoomScale - 1) < 0.001
                    ? 'btn-primary'
                    : 'btn-secondary'
                }`}
                data-testid="media-viewer-100-btn"
                aria-pressed={zoomMode === 'zoom' && Math.abs(zoomScale - 1) < 0.001}
                disabled={!readyPhoto}
                onClick={setActualSizeView}
              >
                100%
              </button>
            </div>
          )}

          <div className="media-viewer-nav-controls">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="media-viewer-prev-btn"
              aria-label="Previous item"
              disabled={!hasPrev}
              onClick={onNavigatePrev}
            >
              <ChevronLeft size={15} aria-hidden="true" />
              <span>Previous</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="media-viewer-next-btn"
              aria-label="Next item"
              disabled={!hasNext}
              onClick={onNavigateNext}
            >
              <span>Next</span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>

          {typeof window.api?.setPhotoFavorite === 'function' && (
            <button
              type="button"
              className={`btn btn-sm ${isFavoriteLocal ? 'btn-primary' : 'btn-secondary'}`}
              data-testid="viewer-favorite-btn"
              aria-pressed={isFavoriteLocal}
              disabled={favoriteBusy}
              onClick={() => void handleToggleFavorite()}
            >
              <Heart
                size={14}
                fill={isFavoriteLocal ? 'currentColor' : 'none'}
                aria-hidden="true"
              />
              <span>{isFavoriteLocal ? 'Favorited' : 'Favorite'}</span>
            </button>
          )}

          {!isVideo && Boolean(window.api?.getPhotoObservations) && (
            <>
              <button
                type="button"
                className={`btn btn-sm ${showRecognizedNames ? 'btn-primary' : 'btn-secondary'}`}
                data-testid="viewer-toggle-names-btn"
                aria-pressed={showRecognizedNames}
                onClick={toggleShowRecognizedNames}
              >
                <Users size={14} aria-hidden="true" />
                <span>{showRecognizedNames ? 'Hide names' : 'Show names'}</span>
              </button>

              <button
                type="button"
                className={`btn btn-sm ${showFaceBoxes ? 'btn-primary' : 'btn-secondary'}`}
                data-testid="viewer-toggle-people-btn"
                aria-pressed={showFaceBoxes}
                disabled={!readyPhoto}
                onClick={toggleShowFaceBoxes}
              >
                <span>
                  {showFaceBoxes ? 'Hide boxes' : 'Show boxes'}
                  {photoObservations.length > 0 ? ` (${photoObservations.length})` : ''}
                </span>
              </button>

              <button
                type="button"
                className={`btn btn-sm ${isTaggingMode ? 'btn-primary' : 'btn-secondary'}`}
                data-testid="viewer-manual-tag-btn"
                aria-pressed={isTaggingMode}
                disabled={!readyPhoto}
                onClick={() => {
                  const next = !isTaggingMode
                  setIsTaggingMode(next)
                  if (!next) {
                    setDraftBox(null)
                    setPendingManualBox(null)
                  }
                }}
              >
                <Tag size={14} aria-hidden="true" />
                <span>{isTaggingMode ? 'Cancel draw' : 'Tag person or pet'}</span>
              </button>
            </>
          )}

          {!isVideo && onFindSimilar && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="viewer-find-similar-btn"
              onClick={() => {
                onClose()
                onFindSimilar(item)
              }}
            >
              <Search size={14} aria-hidden="true" />
              <span>Find similar</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="media-viewer-details-btn"
            onClick={() => onOpenDetails(item)}
          >
            <Info size={14} aria-hidden="true" />
            <span>Details</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm media-viewer-close-btn"
            data-testid="photos-original-close-btn"
            aria-label="Close viewer"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
      </div>

      {!isVideo && readyPhoto?.sourceKind === 'cached_preview' && (
        <div
          className="media-viewer-banner media-viewer-banner-warning"
          data-testid="media-viewer-cached-notice"
          role="status"
        >
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            {readyPhoto.notice ??
              'Showing a cached preview only. The original file is currently unavailable and no verified vault copy was found.'}
          </span>
        </div>
      )}

      {readyPhoto?.sourceKind === 'vault_copy' && (
        <div
          className="media-viewer-banner media-viewer-banner-info"
          data-testid="media-viewer-source-notice"
          role="status"
        >
          <Info size={16} aria-hidden="true" />
          <span>
            {readyPhoto.notice ??
              "Showing your protected vault copy — original folder isn't connected."}
          </span>
          <details className="media-viewer-copy-legend" data-testid="media-viewer-copy-legend">
            <summary>About copies</summary>
            <ul>
              <li>
                <strong>Original file:</strong> stays untouched in your folder.
              </li>
              <li>
                <strong>Protected vault copy:</strong> verified copy stored in Personal Vault.
              </li>
              <li>
                <strong>Backup copy:</strong> separate snapshot on another drive or cloud.
              </li>
              <li>
                <strong>Recovered copy:</strong> playable copy created without altering the
                original.
              </li>
              <li>
                <strong>Unavailable original:</strong> original folder isn&apos;t connected right
                now.
              </li>
              <li>
                <strong>Verified copy / Verification pending:</strong> confirms file integrity
                against its recorded fingerprint. A catalog entry alone is not a protected backup.
              </li>
            </ul>
          </details>
        </div>
      )}

      {isVideo && readyVideo?.sourceKind === 'vault_copy' && !playingDerived && (
        <div
          className="media-viewer-banner media-viewer-banner-info"
          data-testid="media-viewer-source-notice"
          role="status"
        >
          <Info size={16} aria-hidden="true" />
          <span>
            {readyVideo.notice ??
              "Showing your protected vault copy — original folder isn't connected."}
          </span>
        </div>
      )}

      {isVideo && playingDerived && (
        <div
          className="media-viewer-banner media-viewer-banner-info"
          data-testid="media-viewer-recovered-notice"
          role="status"
        >
          <Info size={16} aria-hidden="true" />
          <span>Playing a recovered copy — created without altering the original file.</span>
        </div>
      )}

      {mismatchNotice && (
        <div className="media-viewer-banner media-viewer-banner-info" role="status">
          <Film size={16} aria-hidden="true" />
          <span>{mismatchNotice}</span>
        </div>
      )}

      {!isVideo && showRecognizedNames && photoObservations.length > 0 && (
        <div
          className="viewer-recognized-names-strip"
          data-testid="viewer-recognized-names-strip"
          aria-label="People and pets in this photograph"
        >
          <span className="viewer-recognized-strip-label">In this photo:</span>
          <div className="viewer-recognized-chips">
            {photoObservations.map((obs) => {
              const targetId = obs.identityId ?? obs.suggestedIdentityId
              const isConfirmed = obs.assignmentState === 'confirmed'
              const isAutoMatched = obs.assignmentState === 'auto_matched'
              const isSuggestion = obs.assignmentState === 'needs_review'
              const rawName = obs.identityName ?? obs.suggestedIdentityName
              const chipLabel = rawName
                ? isSuggestion
                  ? `Might be ${rawName}?`
                  : rawName
                : obs.subjectKind === 'human_face'
                  ? 'Unnamed person'
                  : `Unnamed ${obs.species}`
              const stateText = isConfirmed
                ? 'Confirmed'
                : isAutoMatched
                  ? 'Auto-matched'
                  : isSuggestion
                    ? 'Suggestion'
                    : 'Not named yet'
              const isActive = activeObs?.id === obs.id
              return (
                <div
                  key={obs.id}
                  className={`viewer-recognized-chip ${isConfirmed ? 'is-confirmed' : isAutoMatched ? 'is-matched' : isSuggestion ? 'is-review' : 'is-unknown'}${isActive ? ' is-selected' : ''}`}
                  data-testid={`viewer-recognized-chip-${obs.id}`}
                >
                  {targetId && onSelectIdentity && !isSuggestion ? (
                    <button
                      type="button"
                      className="viewer-recognized-chip-name"
                      title={`View all photos of ${rawName ?? chipLabel}`}
                      onClick={() => {
                        onClose()
                        onSelectIdentity(targetId)
                      }}
                    >
                      {chipLabel}
                    </button>
                  ) : (
                    <span className="viewer-recognized-chip-name">{chipLabel}</span>
                  )}
                  <span className="viewer-recognized-chip-state">{stateText}</span>
                  <button
                    type="button"
                    className="viewer-recognized-chip-action"
                    data-testid={`viewer-recognized-edit-${obs.id}`}
                    aria-label={`Manage tag for ${chipLabel}`}
                    onClick={() => {
                      setActiveObs(obs)
                      setActiveObsNameInput(obs.identityName ?? obs.suggestedIdentityName ?? '')
                    }}
                  >
                    {rawName ? 'Edit' : 'Add name'}
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="original-photo-body media-viewer-body">
        {!isVideo && (
          <div
            ref={stageRef}
            className={`media-viewer-stage ${
              isTaggingMode
                ? 'is-tagging'
                : zoomMode === 'zoom'
                  ? isDragging
                    ? 'is-dragging'
                    : 'is-pannable'
                  : 'is-fit'
            }`}
            data-testid="media-viewer-stage"
            onWheel={handleStageWheel}
            onDoubleClick={isTaggingMode ? undefined : handleStageDoubleClick}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseEnd}
            onMouseLeave={handleMouseEnd}
          >
            {photoLoading && (
              <p className="original-photo-status" role="status">
                Loading full-resolution photograph…
              </p>
            )}
            {!photoLoading && photoError && (
              <div className="original-photo-error-panel">
                <p
                  className="original-photo-error error-text"
                  data-testid="photos-original-error"
                  role="alert"
                >
                  {photoError}
                </p>
                <div className="original-photo-error-actions">
                  {photoErrorStatus !== 'unsupported' && hasOriginalPhotoApi && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      data-testid="photos-original-retry-btn"
                      onClick={() => {
                        setPhotoLoading(true)
                        setPhotoError(null)
                        setPhotoErrorRaw(null)
                        setPhotoErrorStatus(null)
                        setPhotoRetryCount((c) => c + 1)
                      }}
                    >
                      Retry
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => onOpenDetails(item)}
                  >
                    Open details
                  </button>
                </div>
                {photoErrorRaw && sanitizeDiagnosticDetail(photoErrorRaw) !== photoError && (
                  <details className="original-photo-tech-details">
                    <summary>Technical details</summary>
                    <code>{sanitizeDiagnosticDetail(photoErrorRaw)}</code>
                  </details>
                )}
              </div>
            )}
            {!photoLoading &&
              readyPhoto &&
              (() => {
                const fitFrame =
                  zoomMode === 'fit'
                    ? computeFitFrameSize(
                        readyPhoto.width,
                        readyPhoto.height,
                        stageSize.width,
                        stageSize.height
                      )
                    : null

                const zoomImageStyle =
                  zoomMode === 'fit'
                    ? undefined
                    : {
                        width: `${readyPhoto.width}px`,
                        height: `${readyPhoto.height}px`,
                        maxWidth: 'none',
                        maxHeight: 'none',
                        transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoomScale})`,
                        transformOrigin: 'center center'
                      }

                const activeOverlayScale = zoomMode === 'zoom' ? Math.max(0.2, zoomScale) : 1
                const canRenderOverlayFrame = showFaceBoxes || isTaggingMode

                const frameStyle =
                  zoomMode === 'fit'
                    ? fitFrame
                      ? { width: `${fitFrame.width}px`, height: `${fitFrame.height}px` }
                      : { inset: 0 }
                    : zoomImageStyle

                return (
                  <>
                    <img
                      src={readyPhoto.dataUrl}
                      alt={item.fileName}
                      draggable={false}
                      data-testid="photos-original-img"
                      data-zoom-mode={
                        zoomMode === 'fit'
                          ? 'fit'
                          : Math.abs(zoomScale - 1) < 0.001
                            ? 'actual'
                            : 'custom'
                      }
                      data-zoom-scale={
                        zoomMode === 'fit' ? fitRatio.toFixed(2) : zoomScale.toFixed(2)
                      }
                      className={`original-photo-img media-viewer-img ${
                        zoomMode === 'fit' ? 'media-viewer-img-fit' : 'media-viewer-img-zoom'
                      }`}
                      style={zoomImageStyle}
                    />

                    {canRenderOverlayFrame && frameStyle && (
                      <div
                        ref={frameRef}
                        className="media-viewer-overlay-frame"
                        data-testid="viewer-transform-frame"
                        style={frameStyle}
                      >
                        <div
                          className="viewer-people-overlay-layer"
                          data-testid="viewer-people-overlay-layer"
                        >
                          {photoObservations.map((obs) => {
                            const label =
                              obs.identityName ??
                              obs.suggestedIdentityName ??
                              (obs.subjectKind === 'human_face'
                                ? 'Unnamed person'
                                : `Unnamed ${obs.species}`)
                            const stateClass =
                              obs.assignmentState === 'confirmed'
                                ? 'is-confirmed'
                                : obs.assignmentState === 'needs_review'
                                  ? 'is-review'
                                  : obs.assignmentState === 'auto_matched'
                                    ? 'is-matched'
                                    : 'is-unknown'
                            return (
                              <button
                                key={obs.id}
                                type="button"
                                data-testid={`viewer-obs-box-${obs.id}`}
                                className={`viewer-obs-box ${stateClass} ${activeObs?.id === obs.id ? 'is-selected' : ''}`}
                                style={{
                                  left: `${obs.bbox.x * 100}%`,
                                  top: `${obs.bbox.y * 100}%`,
                                  width: `${obs.bbox.w * 100}%`,
                                  height: `${obs.bbox.h * 100}%`,
                                  borderWidth: `${Math.max(0.75, 2 / activeOverlayScale)}px`,
                                  pointerEvents: isTaggingMode ? 'none' : 'auto'
                                }}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  if (!isTaggingMode) {
                                    setActiveObs(obs)
                                    setActiveObsNameInput(
                                      obs.identityName ?? obs.suggestedIdentityName ?? ''
                                    )
                                    setActiveObsReassignId('')
                                    setPendingManualBox(null)
                                  }
                                }}
                              >
                                <span
                                  className="viewer-obs-label"
                                  style={
                                    activeOverlayScale !== 1
                                      ? {
                                          transform: `scale(${1 / activeOverlayScale})`,
                                          transformOrigin: 'top left'
                                        }
                                      : undefined
                                  }
                                >
                                  {label}
                                  {obs.assignmentState === 'needs_review' ? ' ?' : ''}
                                </span>
                              </button>
                            )
                          })}

                          {(draftBox ?? pendingManualBox) && (
                            <div
                              className="viewer-obs-box is-draft"
                              data-testid="viewer-draft-box"
                              style={{
                                left: `${(draftBox ?? pendingManualBox)!.x * 100}%`,
                                top: `${(draftBox ?? pendingManualBox)!.y * 100}%`,
                                width: `${(draftBox ?? pendingManualBox)!.w * 100}%`,
                                height: `${(draftBox ?? pendingManualBox)!.h * 100}%`,
                                borderWidth: `${Math.max(0.75, 2 / activeOverlayScale)}px`
                              }}
                            />
                          )}
                        </div>
                      </div>
                    )}
                  </>
                )
              })()}

            {isTaggingMode && !pendingManualBox && (
              <div className="viewer-tagging-hint" role="status">
                Drag a box around a person or pet to tag them.
              </div>
            )}
          </div>
        )}

        {isVideo && (
          <div
            ref={videoContainerRef}
            className="video-player-container"
            data-testid="video-player-container"
          >
            {videoLoading && (
              <p className="original-photo-status" role="status">
                Preparing video playback…
              </p>
            )}

            {!videoLoading && (videoError || runtimeVideoFailure) && (
              <div className="video-fallback-card" data-testid="video-fallback-panel" role="alert">
                <AlertTriangle size={28} aria-hidden="true" />
                <div className="video-fallback-content">
                  <strong>
                    {failedVideo?.status === 'missing'
                      ? 'Video file unavailable'
                      : failedVideo?.status === 'corrupt'
                        ? 'Unreadable video file'
                        : 'Cannot play this video inside the app'}
                  </strong>
                  <p data-testid="photos-original-error">{runtimeVideoFailure ?? videoError}</p>
                  {canOpenDefaultOnFailure && (
                    <div className="video-fallback-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="video-open-default-player-btn"
                        disabled={defaultPlayerBusy}
                        onClick={() => void handleOpenInDefaultPlayer()}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        <span>
                          {defaultPlayerBusy ? 'Opening default player…' : 'Open in default player'}
                        </span>
                      </button>
                    </div>
                  )}
                  <VideoRecoverySection
                    locationId={item.id}
                    playingDerived={playingDerived}
                    onPlayDerived={(recoveryId) => void handlePlayDerivedVideo(recoveryId)}
                    onPlayOriginal={handleSwitchBackToOriginal}
                  />
                  {defaultPlayerFeedback && (
                    <p
                      className={defaultPlayerFeedback.ok ? 'sub-text' : 'error-text'}
                      data-testid="video-default-player-feedback"
                      role="status"
                    >
                      {defaultPlayerFeedback.ok
                        ? (defaultPlayerFeedback.message ??
                          `Opened ${defaultPlayerFeedback.launchedFileName ?? item.fileName} in your default media player.`)
                        : (defaultPlayerFeedback.error ?? 'Could not launch default player.')}
                    </p>
                  )}
                </div>
              </div>
            )}

            {!videoLoading && readyVideo && !runtimeVideoFailure && (
              <>
                <div className="video-element-wrapper">
                  <video
                    key={readyVideo.streamUrl}
                    ref={videoRef}
                    className="video-player-element"
                    data-testid="media-viewer-video"
                    src={readyVideo.streamUrl}
                    playsInline
                    preload="metadata"
                    onClick={togglePlayPause}
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    onEnded={() => setIsPlaying(false)}
                    onTimeUpdate={(e) => {
                      setCurrentTimeSec(e.currentTarget.currentTime || 0)
                    }}
                    onDurationChange={(e) => {
                      const dur = e.currentTarget.duration
                      if (Number.isFinite(dur) && dur > 0) {
                        setDurationSec(dur)
                      }
                    }}
                    onVolumeChange={(e) => {
                      setVolume(e.currentTarget.volume)
                      setIsMuted(e.currentTarget.muted)
                    }}
                    onLoadedMetadata={(e) => {
                      const el = e.currentTarget
                      if (Number.isFinite(el.duration) && el.duration > 0) {
                        setDurationSec(el.duration)
                      }
                      if (
                        !appliedInitialSeekRef.current &&
                        typeof initialSeekMs === 'number' &&
                        Number.isFinite(initialSeekMs) &&
                        initialSeekMs >= 0
                      ) {
                        const targetSec = initialSeekMs / 1000
                        const clamped =
                          Number.isFinite(el.duration) && el.duration > 0
                            ? Math.min(targetSec, Math.max(0, el.duration - 0.1))
                            : targetSec
                        el.currentTime = clamped
                        appliedInitialSeekRef.current = true
                      }
                      if (
                        readyVideo.hasVideoTrack &&
                        el.readyState >= 2 &&
                        el.videoWidth === 0 &&
                        el.videoHeight === 0
                      ) {
                        setRuntimeVideoFailure(
                          buildUnsupportedVideoMessage(readyVideo.container, readyVideo.videoCodec)
                        )
                      }
                    }}
                    onLoadedData={(e) => {
                      const el = e.currentTarget
                      if (readyVideo.hasVideoTrack && el.videoWidth === 0 && el.videoHeight === 0) {
                        setRuntimeVideoFailure(
                          buildUnsupportedVideoMessage(readyVideo.container, readyVideo.videoCodec)
                        )
                      }
                    }}
                    onCanPlay={(e) => {
                      const el = e.currentTarget
                      if (readyVideo.hasVideoTrack && el.videoWidth === 0 && el.videoHeight === 0) {
                        setRuntimeVideoFailure(
                          buildUnsupportedVideoMessage(readyVideo.container, readyVideo.videoCodec)
                        )
                      }
                    }}
                    onError={() => {
                      setRuntimeVideoFailure(
                        buildUnsupportedVideoMessage(readyVideo.container, readyVideo.videoCodec)
                      )
                    }}
                  />
                </div>

                <div className="video-controls-bar" data-testid="video-controls-bar">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="video-play-pause-btn"
                    aria-label={isPlaying ? 'Pause video' : 'Play video'}
                    onClick={togglePlayPause}
                  >
                    {isPlaying ? (
                      <Pause size={15} aria-hidden="true" />
                    ) : (
                      <Play size={15} aria-hidden="true" />
                    )}
                    <span>{isPlaying ? 'Pause' : 'Play'}</span>
                  </button>

                  <input
                    type="range"
                    className="video-seek-slider"
                    data-testid="video-seek-slider"
                    aria-label="Seek video"
                    min={0}
                    max={effectiveDurationSec > 0 ? effectiveDurationSec : 0}
                    step={0.1}
                    value={Math.min(
                      currentTimeSec,
                      effectiveDurationSec > 0 ? effectiveDurationSec : 0
                    )}
                    disabled={effectiveDurationSec <= 0}
                    onChange={(e) => handleSeek(Number(e.target.value))}
                  />

                  <span className="video-time-readout" data-testid="video-time-readout">
                    {formatSeconds(currentTimeSec)} / {formatSeconds(effectiveDurationSec)}
                  </span>

                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="video-mute-btn"
                    aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                    onClick={toggleMute}
                  >
                    {isMuted || volume === 0 ? (
                      <VolumeX size={15} aria-hidden="true" />
                    ) : (
                      <Volume2 size={15} aria-hidden="true" />
                    )}
                  </button>

                  <input
                    type="range"
                    className="video-volume-slider"
                    data-testid="video-volume-slider"
                    aria-label="Volume"
                    min={0}
                    max={1}
                    step={0.05}
                    value={isMuted ? 0 : volume}
                    onChange={(e) => handleVolumeChange(Number(e.target.value))}
                  />

                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="video-fullscreen-btn"
                    aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                    onClick={toggleFullscreen}
                  >
                    {isFullscreen ? (
                      <Minimize2 size={15} aria-hidden="true" />
                    ) : (
                      <Maximize2 size={15} aria-hidden="true" />
                    )}
                  </button>

                  {readyVideo.canOpenInDefaultPlayer && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      data-testid="video-open-default-player-btn"
                      disabled={defaultPlayerBusy}
                      onClick={() => void handleOpenInDefaultPlayer()}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      <span>Open in default player</span>
                    </button>
                  )}
                </div>
                <VideoRecoverySection
                  className="video-recovery-dark-surface"
                  locationId={item.id}
                  playingDerived={playingDerived}
                  onPlayDerived={(recoveryId) => void handlePlayDerivedVideo(recoveryId)}
                  onPlayOriginal={handleSwitchBackToOriginal}
                />

                {defaultPlayerFeedback && (
                  <div
                    className={`media-viewer-banner ${
                      defaultPlayerFeedback.ok
                        ? 'media-viewer-banner-info'
                        : 'media-viewer-banner-warning'
                    }`}
                    data-testid="video-default-player-feedback"
                    role="status"
                  >
                    <span>
                      {defaultPlayerFeedback.ok
                        ? (defaultPlayerFeedback.message ??
                          `Opened ${defaultPlayerFeedback.launchedFileName ?? item.fileName} in your default media player.`)
                        : (defaultPlayerFeedback.error ?? 'Could not launch default player.')}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {(tagError || tagFeedback || (!isVideo && (pendingManualBox || activeObs))) && (
        <div className="viewer-people-action-bar" data-testid="viewer-people-action-bar">
          {tagError && (
            <p className="error-text" role="alert">
              {tagError}
            </p>
          )}
          {tagFeedback && (
            <p className="sub-text" role="status" data-testid="viewer-people-saved-feedback">
              {tagFeedback}
            </p>
          )}

          {pendingManualBox && (
            <div className="viewer-manual-tag-panel" data-testid="viewer-manual-tag-panel">
              <strong>Who is this?</strong>
              <select
                aria-label="Person or animal type"
                value={manualSpecies}
                onChange={(e) => setManualSpecies(e.target.value)}
              >
                <option value="human">Person</option>
                <option value="dog">Dog</option>
                <option value="cat">Cat</option>
                <option value="rabbit">Rabbit</option>
                <option value="animal">Other pet / animal</option>
              </select>

              <select
                aria-label="Choose existing person or pet"
                value={manualSelectedIdentityId}
                onChange={(e) => setManualSelectedIdentityId(e.target.value)}
              >
                <option value="">Create a new profile…</option>
                {knownIdentities.map((id) => (
                  <option key={id.id} value={id.id}>
                    {id.displayName ?? `Unnamed ${id.kind === 'person' ? 'person' : id.species}`}
                  </option>
                ))}
              </select>

              {!manualSelectedIdentityId && (
                <input
                  type="text"
                  aria-label="Enter a name for new profile"
                  placeholder="Enter a name (or leave blank)"
                  value={manualNewName}
                  onChange={(e) => setManualNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !tagBusy) {
                      e.preventDefault()
                      void handleSaveManualObservation()
                    }
                  }}
                />
              )}

              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="viewer-save-manual-tag-btn"
                disabled={tagBusy}
                onClick={() => void handleSaveManualObservation()}
              >
                Save tag
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setPendingManualBox(null)
                  setIsTaggingMode(false)
                }}
              >
                Cancel
              </button>
            </div>
          )}

          {activeObs && !pendingManualBox && (
            <div className="viewer-obs-action-panel" data-testid="viewer-obs-action-panel">
              <strong>
                {activeObs.identityName ??
                  activeObs.suggestedIdentityName ??
                  (activeObs.subjectKind === 'human_face'
                    ? 'Unnamed person'
                    : `Unnamed ${activeObs.species}`)}
              </strong>
              {(activeObs.identityId || activeObs.suggestedIdentityId) &&
                activeObs.assignmentState !== 'confirmed' && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={tagBusy}
                    onClick={() => void handleAssignActiveObs('confirm')}
                  >
                    Yes, confirm
                  </button>
                )}
              {(activeObs.identityId || activeObs.suggestedIdentityId) && onSelectIdentity && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="viewer-obs-view-gallery-btn"
                  onClick={() => {
                    const targetId = activeObs.identityId ?? activeObs.suggestedIdentityId
                    if (!targetId) return
                    onClose()
                    onSelectIdentity(targetId)
                  }}
                >
                  View all photos
                </button>
              )}
              {(activeObs.identityId || activeObs.suggestedIdentityId) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={tagBusy}
                  onClick={() =>
                    void handleAssignActiveObs(
                      'reject',
                      activeObs.identityId ?? activeObs.suggestedIdentityId
                    )
                  }
                >
                  {activeObs.identityKind === 'pet' ? 'Wrong pet' : 'Wrong person'}
                </button>
              )}
              <input
                type="text"
                data-testid="viewer-obs-name-input"
                aria-label="Enter or edit person or pet name"
                placeholder="Name this person or pet"
                value={activeObsNameInput}
                maxLength={120}
                onChange={(e) => setActiveObsNameInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && activeObsNameInput.trim() && !tagBusy) {
                    e.preventDefault()
                    void handleSaveActiveObsName()
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="viewer-obs-save-name-btn"
                disabled={tagBusy || !activeObsNameInput.trim()}
                onClick={() => void handleSaveActiveObsName()}
              >
                Save name
              </button>
              <select
                aria-label="Assign to another profile"
                value={activeObsReassignId}
                onChange={(e) => setActiveObsReassignId(e.target.value)}
              >
                <option value="">Assign to profile…</option>
                {knownIdentities.map((id) => (
                  <option key={id.id} value={id.id}>
                    {id.displayName ?? `Unnamed ${id.kind === 'person' ? 'person' : id.species}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!activeObsReassignId || tagBusy}
                onClick={() => {
                  if (activeObsReassignId) {
                    void handleAssignActiveObs('reassign', activeObsReassignId)
                  }
                }}
              >
                Apply
              </button>
              {(activeObs.identityId || activeObs.suggestedIdentityId) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="viewer-obs-unassign-btn"
                  disabled={tagBusy}
                  onClick={() => void handleAssignActiveObs('unassign', null)}
                >
                  Remove identification
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setActiveObs(null)}
              >
                Done
              </button>
            </div>
          )}
        </div>
      )}

      {pendingDuplicate && (
        <DuplicateNameDialog
          proposedName={pendingDuplicate.proposedName}
          sourceIdentity={pendingDuplicate.sourceIdentity}
          existingIdentity={pendingDuplicate.existingIdentity}
          onCombine={pendingDuplicate.onCombine}
          onKeepSeparate={pendingDuplicate.onKeepSeparate}
          onCancel={() => setPendingDuplicate(null)}
        />
      )}
    </>
  )
}

export function MediaViewerModal({
  open,
  items,
  getItemAtIndex,
  totalCount,
  currentIndex,
  onNavigate,
  onClose,
  onOpenDetails,
  onFindSimilar,
  onSelectIdentity,
  initialSeekMs,
  onPeopleUpdated,
  onFavoriteUpdated,
  ensureRangeLoaded,
  restoreFocusTo
}: MediaViewerModalProps): ReactElement | null {
  const modalRef = useRef<HTMLDivElement>(null)
  const [hasNestedDialog, setHasNestedDialog] = useState(false)
  const currentItem =
    open && currentIndex !== null
      ? (getItemAtIndex(currentIndex) ?? items[currentIndex] ?? null)
      : null

  const handleTrapClose = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {})
      return
    }
    onClose()
  }, [onClose])

  useFocusTrap({
    isOpen: open,
    isModal: open,
    isActive: open && !hasNestedDialog,
    containerRef: modalRef,
    onClose: handleTrapClose,
    restoreFocusTo
  })

  // Prefetch adjacent range when navigating across virtualized pages
  useEffect(() => {
    if (!open || currentIndex === null || totalCount <= 0) return
    ensureRangeLoaded?.(Math.max(0, currentIndex - 1), Math.min(totalCount, currentIndex + 2))
  }, [open, currentIndex, totalCount, ensureRangeLoaded])

  const hasPrev = open && currentIndex !== null && currentIndex > 0
  const hasNext = open && currentIndex !== null && currentIndex + 1 < totalCount

  const handleNavigatePrev = useCallback(() => {
    if (!hasPrev || currentIndex === null) return
    onNavigate(currentIndex - 1)
  }, [hasPrev, currentIndex, onNavigate])

  const handleNavigateNext = useCallback(() => {
    if (!hasNext || currentIndex === null) return
    onNavigate(currentIndex + 1)
  }, [hasNext, currentIndex, onNavigate])

  if (!open || !currentItem || currentIndex === null) {
    return null
  }

  return (
    <div
      className="original-photo-backdrop media-viewer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={modalRef}
        className="original-photo-modal media-viewer-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${currentItem.mediaKind === 'video' ? 'Video player' : 'Photo viewer'}: ${currentItem.fileName}`}
        data-testid="photos-original-modal"
        tabIndex={-1}
      >
        <MediaViewerItemContent
          key={currentItem.id}
          item={currentItem}
          currentIndex={currentIndex}
          totalCount={totalCount}
          hasPrev={hasPrev}
          hasNext={hasNext}
          onNavigatePrev={handleNavigatePrev}
          onNavigateNext={handleNavigateNext}
          onClose={onClose}
          onOpenDetails={onOpenDetails}
          onFindSimilar={onFindSimilar}
          onSelectIdentity={onSelectIdentity}
          initialSeekMs={initialSeekMs}
          onPeopleUpdated={onPeopleUpdated}
          onFavoriteUpdated={onFavoriteUpdated}
          onNestedDialogChange={setHasNestedDialog}
        />
      </div>
    </div>
  )
}
