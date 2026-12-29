import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks'

/**
 * Privacy-preserving stage performance & event-loop delay sample.
 * Intentionally excludes personal file paths, document text, media contents, or credentials.
 */
export interface StagePerfSample {
  readonly stage: string
  readonly durationMs: number
  readonly itemCount?: number
  readonly byteCount?: number
  /** True when the stage blocked synchronously for its entire duration (0 event-loop ticks). */
  readonly syncBlockedFullStage: boolean
  /** Worst observed event-loop block in ms (uses durationMs when syncBlockedFullStage is true). */
  readonly effectiveMaxBlockMs: number
  readonly eventLoopDelayMs: {
    readonly p50: number
    readonly p95: number
    readonly max: number
    readonly sampleCount: number
  }
  readonly memoryMB: {
    readonly rssStart: number
    readonly rssEnd: number
    readonly heapUsedStart: number
    readonly heapUsedEnd: number
  }
}

export interface StageRunMetadata {
  readonly itemCount?: number
  readonly byteCount?: number
}

const ALLOWED_STAGE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

/**
 * Sanitizes stage labels so callers cannot accidentally embed filesystem paths or user text.
 */
export function sanitizeStageName(raw: string): string {
  const trimmed = raw.trim()
  if (ALLOWED_STAGE_NAME_RE.test(trimmed)) return trimmed
  const cleaned = trimmed
    .replace(/[^a-zA-Z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
  return cleaned.length > 0 ? cleaned : 'unnamed_stage'
}

function toMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0
  return Number((ns / 1e6).toFixed(2))
}

function toMB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0
  return Number((bytes / (1024 * 1024)).toFixed(1))
}

function readHistogram(hist: IntervalHistogram): StagePerfSample['eventLoopDelayMs'] {
  return {
    p50: toMs(hist.percentile(50)),
    p95: toMs(hist.percentile(95)),
    max: toMs(hist.max),
    sampleCount: hist.count
  }
}

/**
 * Lightweight, privacy-safe profiler that measures wall duration, memory delta,
 * and per-stage Node event-loop delay without storing any user paths or content.
 */
export class StagePerfProfiler {
  private readonly samples: StagePerfSample[] = []
  private readonly resolutionMs: number

  public constructor(options: { readonly resolutionMs?: number } = {}) {
    const res = options.resolutionMs ?? 10
    this.resolutionMs = Number.isFinite(res) && res >= 1 ? Math.floor(res) : 10
  }

  public async measure<T>(
    stage: string,
    fn: () => Promise<T> | T,
    metadata?: StageRunMetadata
  ): Promise<T> {
    const safeStage = sanitizeStageName(stage)
    const hist = monitorEventLoopDelay({ resolution: this.resolutionMs })
    hist.enable()
    const memStart = process.memoryUsage()
    const startMs = performance.now()
    try {
      return await fn()
    } finally {
      const durationMs = Math.max(0, Math.round(performance.now() - startMs))
      hist.disable()
      const memEnd = process.memoryUsage()
      const eld = readHistogram(hist)
      const syncBlockedFullStage = eld.sampleCount === 0 && durationMs >= this.resolutionMs
      const effectiveMaxBlockMs = Math.max(eld.max, syncBlockedFullStage ? durationMs : 0)
      const sample: StagePerfSample = {
        stage: safeStage,
        durationMs,
        ...(typeof metadata?.itemCount === 'number' && Number.isFinite(metadata.itemCount)
          ? { itemCount: Math.max(0, Math.floor(metadata.itemCount)) }
          : {}),
        ...(typeof metadata?.byteCount === 'number' && Number.isFinite(metadata.byteCount)
          ? { byteCount: Math.max(0, Math.floor(metadata.byteCount)) }
          : {}),
        syncBlockedFullStage,
        effectiveMaxBlockMs,
        eventLoopDelayMs: eld,
        memoryMB: {
          rssStart: toMB(memStart.rss),
          rssEnd: toMB(memEnd.rss),
          heapUsedStart: toMB(memStart.heapUsed),
          heapUsedEnd: toMB(memEnd.heapUsed)
        }
      }
      this.samples.push(sample)
    }
  }

  public getSamples(): readonly StagePerfSample[] {
    return this.samples.slice()
  }

  public getWorstStage(): StagePerfSample | null {
    let worst: StagePerfSample | null = null
    for (const s of this.samples) {
      if (!worst || s.effectiveMaxBlockMs > worst.effectiveMaxBlockMs) {
        worst = s
      }
    }
    return worst
  }

  public getSummary(): {
    readonly stageCount: number
    readonly totalDurationMs: number
    readonly worstStage: string | null
    readonly worstEventLoopDelayMaxMs: number
    readonly stages: readonly StagePerfSample[]
  } {
    const worst = this.getWorstStage()
    return {
      stageCount: this.samples.length,
      totalDurationMs: this.samples.reduce((sum, s) => sum + s.durationMs, 0),
      worstStage: worst?.stage ?? null,
      worstEventLoopDelayMaxMs: worst?.effectiveMaxBlockMs ?? 0,
      stages: this.getSamples()
    }
  }

  public reset(): void {
    this.samples.length = 0
  }
}
