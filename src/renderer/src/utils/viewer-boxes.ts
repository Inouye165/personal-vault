export interface NormalizedViewerBbox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface RectLike {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

export function clientPointToNormalized(
  clientX: number,
  clientY: number,
  frameRect: RectLike
): { readonly x: number; readonly y: number } {
  if (frameRect.width <= 0 || frameRect.height <= 0) {
    return { x: 0, y: 0 }
  }
  return {
    x: clamp01((clientX - frameRect.left) / frameRect.width),
    y: clamp01((clientY - frameRect.top) / frameRect.height)
  }
}

export function normalizeDragRect(
  startNorm: { readonly x: number; readonly y: number },
  endNorm: { readonly x: number; readonly y: number }
): NormalizedViewerBbox {
  const x1 = clamp01(Math.min(startNorm.x, endNorm.x))
  const y1 = clamp01(Math.min(startNorm.y, endNorm.y))
  const x2 = clamp01(Math.max(startNorm.x, endNorm.x))
  const y2 = clamp01(Math.max(startNorm.y, endNorm.y))
  return {
    x: x1,
    y: y1,
    w: Math.max(0, x2 - x1),
    h: Math.max(0, y2 - y1)
  }
}

export function computeFitFrameSize(
  imageWidth: number,
  imageHeight: number,
  stageWidth: number,
  stageHeight: number
): { readonly width: number; readonly height: number } | null {
  if (imageWidth <= 0 || imageHeight <= 0 || stageWidth <= 0 || stageHeight <= 0) {
    return null
  }
  const ratio = Math.min(stageWidth / imageWidth, stageHeight / imageHeight, 1)
  return {
    width: Math.max(1, Math.round(imageWidth * ratio)),
    height: Math.max(1, Math.round(imageHeight * ratio))
  }
}
