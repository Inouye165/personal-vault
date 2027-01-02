// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { AutoVideoIndexScheduler } from '../../src/main/services/video/auto-video-index-scheduler'
import type { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'

describe('Batch A3: AutoVideoIndexScheduler', () => {
  it('processes pending videos in bounded batches until complete', async () => {
    let remaining = 5
    const indexPendingVideos = vi.fn().mockImplementation(async () => {
      const processed = Math.min(2, remaining)
      remaining -= processed
      return {
        processedVideos: processed,
        indexedVideos: processed,
        skippedVideos: 0,
        keyframesStored: processed * 2,
        duplicatesSuppressed: 0,
        toolsAvailable: true,
        modelReady: true,
        coverage: {
          totalVideos: 5,
          indexedVideos: 5 - remaining,
          pendingVideos: remaining,
          totalKeyframes: (5 - remaining) * 2
        }
      }
    })

    const scheduler = new AutoVideoIndexScheduler({
      videoVisualIndexService: { indexPendingVideos } as unknown as VideoVisualIndexService,
      batchSize: 2,
      idleIntervalMs: 50
    })

    const res = await scheduler.runPass()
    expect(res).toEqual({ indexedVideos: 5, skippedVideos: 0, stoppedReason: 'complete' })
    expect(indexPendingVideos).toHaveBeenCalledTimes(3)
    scheduler.shutdown()
  })

  it('stops gracefully when model/tools are unavailable and aborts cleanly on shutdown', async () => {
    const indexPendingVideos = vi.fn().mockResolvedValueOnce({
      processedVideos: 0,
      indexedVideos: 0,
      skippedVideos: 0,
      keyframesStored: 0,
      duplicatesSuppressed: 0,
      toolsAvailable: true,
      modelReady: false,
      coverage: { totalVideos: 2, indexedVideos: 0, pendingVideos: 2, totalKeyframes: 0 }
    })

    const scheduler = new AutoVideoIndexScheduler({
      videoVisualIndexService: { indexPendingVideos } as unknown as VideoVisualIndexService,
      batchSize: 2,
      idleIntervalMs: 50
    })

    const unavail = await scheduler.runPass()
    expect(unavail.stoppedReason).toBe('unavailable')
    scheduler.shutdown()

    const afterShutdown = await scheduler.runPass()
    expect(afterShutdown.stoppedReason).toBe('aborted')
  })

  it('invokes onBatchIndexed only when indexedVideos > 0 and ignores listener errors', async () => {
    const batches = [
      { processedVideos: 2, indexedVideos: 2, skippedVideos: 0, pendingVideos: 1 },
      { processedVideos: 1, indexedVideos: 0, skippedVideos: 1, pendingVideos: 0 }
    ]
    let idx = 0
    const indexPendingVideos = vi.fn().mockImplementation(async () => {
      const b = batches[idx++] ?? {
        processedVideos: 0,
        indexedVideos: 0,
        skippedVideos: 0,
        pendingVideos: 0
      }
      return {
        processedVideos: b.processedVideos,
        indexedVideos: b.indexedVideos,
        skippedVideos: b.skippedVideos,
        keyframesStored: b.indexedVideos,
        duplicatesSuppressed: 0,
        toolsAvailable: true,
        modelReady: true,
        coverage: {
          totalVideos: 3,
          indexedVideos: 2,
          pendingVideos: b.pendingVideos,
          totalKeyframes: 2
        }
      }
    })

    const onBatchIndexed = vi.fn(() => {
      throw new Error('listener boom')
    })
    const scheduler = new AutoVideoIndexScheduler({
      videoVisualIndexService: { indexPendingVideos } as unknown as VideoVisualIndexService,
      batchSize: 2,
      idleIntervalMs: 50,
      onBatchIndexed
    })

    const res = await scheduler.runPass()
    expect(res).toEqual({ indexedVideos: 2, skippedVideos: 1, stoppedReason: 'complete' })
    expect(onBatchIndexed).toHaveBeenCalledTimes(1)
    expect(onBatchIndexed).toHaveBeenCalledWith(expect.objectContaining({ indexedVideos: 2 }))
    scheduler.shutdown()
  })
})
