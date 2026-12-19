import { describe, expect, it } from 'vitest'
import {
  clientPointToNormalized,
  computeFitFrameSize,
  normalizeDragRect
} from '../../src/renderer/src/utils/viewer-boxes'

describe('MediaViewerModal People & Pets Box Math', () => {
  it('computes exact fit frame dimensions preserving aspect ratio with letterboxing space outside', () => {
    // Wide stage (1000x800), portrait photo (1000x2000) -> fit ratio 0.4 -> 400x800
    const fit = computeFitFrameSize(1000, 2000, 1000, 800)
    expect(fit).toEqual({ width: 400, height: 800 })

    // Upscaling capped at 1x for small images (300x200 in 1000x800)
    const small = computeFitFrameSize(300, 200, 1000, 800)
    expect(small).toEqual({ width: 300, height: 200 })
  })

  it('maps zoomed and panned DOMRect pointer coordinates accurately into normalized [0, 1] box coordinates', () => {
    // Simulate frameRect shifted by pan and scaled by zoom (high-DPI / CSS transform rect)
    const transformedFrameRect = {
      left: 150,
      top: 80,
      width: 600,
      height: 400
    }

    const start = clientPointToNormalized(300, 180, transformedFrameRect)
    const end = clientPointToNormalized(450, 380, transformedFrameRect)
    expect(start).toEqual({ x: 0.25, y: 0.25 })
    expect(end).toEqual({ x: 0.5, y: 0.75 })

    // Reverse drag (bottom-right to top-left) still normalizes cleanly
    const box = normalizeDragRect(end, start)
    expect(box.x).toBeCloseTo(0.25, 6)
    expect(box.y).toBeCloseTo(0.25, 6)
    expect(box.w).toBeCloseTo(0.25, 6)
    expect(box.h).toBeCloseTo(0.5, 6)
  })

  it('clamps pointer drags outside the frame boundaries to [0, 1]', () => {
    const frameRect = { left: 100, top: 100, width: 200, height: 200 }
    const outsideStart = clientPointToNormalized(50, 20, frameRect)
    const outsideEnd = clientPointToNormalized(400, 500, frameRect)
    expect(normalizeDragRect(outsideStart, outsideEnd)).toEqual({ x: 0, y: 0, w: 1, h: 1 })
  })
})
