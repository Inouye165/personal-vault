/**
 * Personal Vault — Automatic Background Video Indexing Scheduler (Batch A3)
 *
 * Non-blocking, bounded background scheduler that automatically processes
 * pending videos once FFmpeg/FFprobe and the local CLIP model are ready.
 * - Yields between batches so browsing and search stay responsive.
 * - Stops cleanly on shutdown() with AbortSignal cancellation.
 * - Prevents overlapping runs and respects anti-starvation skipping.
 */

import type { VideoVisualIndexService, VideoVisualIndexSummary } from './video-visual-index-service'

export interface AutoVideoIndexSchedulerOptions {
  readonly videoVisualIndexService: VideoVisualIndexService
  readonly batchSize?: number
  readonly idleIntervalMs?: number
  readonly yieldDelayMs?: number
  readonly shouldYield?: () => boolean
  readonly onBatchIndexed?: (summary: VideoVisualIndexSummary) => void
  readonly log?: (message: string) => void
}

export class AutoVideoIndexScheduler {
  private readonly service: VideoVisualIndexService
  private readonly batchSize: number
  private readonly idleIntervalMs: number
  private readonly yieldDelayMs: number
  private readonly shouldYield?: () => boolean
  private readonly onBatchIndexed?: (summary: VideoVisualIndexSummary) => void
  private readonly log?: (message: string) => void

  private timer: ReturnType<typeof setTimeout> | null = null
  private abortController: AbortController | null = null
  private activeRunPromise: Promise<unknown> | null = null
  private isRunning = false
  private isShutdown = false
  private pendingKick = false

  public constructor(options: AutoVideoIndexSchedulerOptions) {
    this.service = options.videoVisualIndexService
    this.batchSize = Math.max(1, Math.min(10, options.batchSize ?? 3))
    this.idleIntervalMs = Math.max(50, options.idleIntervalMs ?? 2_000)
    this.yieldDelayMs = Math.max(50, options.yieldDelayMs ?? this.idleIntervalMs)
    this.shouldYield = options.shouldYield
    this.onBatchIndexed = options.onBatchIndexed
    this.log = options.log
  }

  public schedule(delayMs = 5_000): void {
    if (this.isShutdown) return
    if (this.isRunning) {
      this.pendingKick = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(
      () => {
        this.timer = null
        void this.runPass()
      },
      Math.max(0, delayMs)
    )
    this.timer.unref?.()
  }

  public async runPass(): Promise<{
    readonly indexedVideos: number
    readonly skippedVideos: number
    readonly stoppedReason: 'complete' | 'unavailable' | 'aborted' | 'yielded' | 'error'
  }> {
    if (this.isShutdown) {
      return { indexedVideos: 0, skippedVideos: 0, stoppedReason: 'aborted' }
    }
    if (this.isRunning) {
      this.pendingKick = true
      return { indexedVideos: 0, skippedVideos: 0, stoppedReason: 'aborted' }
    }

    this.isRunning = true
    const ac = new AbortController()
    this.abortController = ac
    let totalIndexed = 0
    let totalSkipped = 0
    let releaseRun!: () => void
    this.activeRunPromise = new Promise<void>((resolve) => {
      releaseRun = resolve
    })

    let yielded = false
    try {
      while (!this.isShutdown && !ac.signal.aborted) {
        if (this.shouldYield?.()) {
          yielded = true
          this.pendingKick = true
          this.log?.('[AutoVideoIndexScheduler] yielding to interactive work')
          return {
            indexedVideos: totalIndexed,
            skippedVideos: totalSkipped,
            stoppedReason: 'yielded'
          }
        }
        const res = await this.service.indexPendingVideos({
          limit: this.batchSize,
          signal: ac.signal
        })
        totalIndexed += res.indexedVideos
        totalSkipped += res.skippedVideos
        if (res.indexedVideos > 0) {
          try {
            this.onBatchIndexed?.(res)
          } catch {
            // keep background scheduler resilient to listener errors
          }
        }

        if (!res.toolsAvailable || !res.modelReady) {
          return {
            indexedVideos: totalIndexed,
            skippedVideos: totalSkipped,
            stoppedReason: 'unavailable'
          }
        }
        if (ac.signal.aborted) {
          return {
            indexedVideos: totalIndexed,
            skippedVideos: totalSkipped,
            stoppedReason: 'aborted'
          }
        }
        const pendingIdentity = res.coverage.pendingIdentityVideos ?? 0
        if (
          res.processedVideos === 0 ||
          (res.coverage.pendingVideos === 0 && pendingIdentity === 0)
        ) {
          return {
            indexedVideos: totalIndexed,
            skippedVideos: totalSkipped,
            stoppedReason: 'complete'
          }
        }

        // Yield cooperatively between batches so foreground UI stays responsive
        await new Promise<void>((resolve) => {
          if (ac.signal.aborted) {
            resolve()
            return
          }
          const onAbort = (): void => {
            clearTimeout(t)
            resolve()
          }
          const t = setTimeout(() => {
            ac.signal.removeEventListener('abort', onAbort)
            resolve()
          }, this.idleIntervalMs)
          ac.signal.addEventListener('abort', onAbort, { once: true })
          t.unref?.()
        })
      }
      return {
        indexedVideos: totalIndexed,
        skippedVideos: totalSkipped,
        stoppedReason: 'aborted'
      }
    } catch (err) {
      this.log?.(
        `[AutoVideoIndexScheduler] paused: ${err instanceof Error ? err.message : String(err)}`
      )
      return {
        indexedVideos: totalIndexed,
        skippedVideos: totalSkipped,
        stoppedReason: 'error'
      }
    } finally {
      this.isRunning = false
      if (this.abortController === ac) this.abortController = null
      releaseRun()
      this.activeRunPromise = null
      if (this.pendingKick && !this.isShutdown) {
        this.pendingKick = false
        this.schedule(yielded ? this.yieldDelayMs : this.idleIntervalMs)
      }
    }
  }

  public async shutdown(timeoutMs = 5_000): Promise<void> {
    this.isShutdown = true
    this.pendingKick = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }
    const active = this.activeRunPromise
    if (active) {
      await Promise.race([
        active.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs)
          t.unref?.()
        })
      ])
    }
  }
}
