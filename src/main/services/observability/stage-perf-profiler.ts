import { createHash } from 'node:crypto'
import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks'
import { cpus, totalmem } from 'node:os'

export type StagePerfCategory = 'fixture' | 'app' | 'verify'

/**
 * Privacy-preserving stage performance & event-loop delay sample.
 * Intentionally excludes personal file paths, document text, media contents, or credentials.
 */
export interface StagePerfSample {
  readonly stage: string
  readonly category: StagePerfCategory
  readonly durationMs: number
  readonly itemCount?: number
  readonly byteCount?: number
  readonly opCount?: number
  readonly itemsPerSec?: number
  readonly mibPerSec?: number
  /** True when the stage blocked synchronously for its entire duration (0 event-loop ticks). */
  readonly syncBlockedFullStage: boolean
  /** True when event-loop histogram collected zero ticks during the stage. */
  readonly zeroTickStage: boolean
  /** Worst observed event-loop block in ms (uses durationMs when syncBlockedFullStage is true). */
  readonly effectiveMaxBlockMs: number
  /** Estimated count of stalls exceeding 50 ms / 250 ms based on max block & exceeds flags. */
  readonly stallsOver50Ms: number
  readonly stallsOver250Ms: number
  readonly eventLoopDelayMs: {
    readonly p50: number
    readonly p95: number
    readonly p99: number
    readonly max: number
    readonly sampleCount: number
  }
  readonly memoryMB: {
    readonly rssStart: number
    readonly rssPeak: number
    readonly rssEnd: number
    readonly heapUsedStart: number
    readonly heapUsedPeak: number
    readonly heapUsedEnd: number
    readonly externalPeak: number
  }
}

export interface StageRunMetadata {
  readonly itemCount?: number
  readonly byteCount?: number
  readonly opCount?: number
  readonly category?: StagePerfCategory
}

export interface StagePerfSummary {
  readonly stageCount: number
  readonly totalDurationMs: number
  readonly appDurationMs: number
  readonly fixtureDurationMs: number
  readonly verifyDurationMs: number
  readonly worstStage: string | null
  readonly worstAppStage: string | null
  readonly worstEventLoopDelayMaxMs: number
  readonly worstAppEventLoopDelayMaxMs: number
  readonly stages: readonly StagePerfSample[]
}

export interface StagePerfJsonReport extends StagePerfSummary {
  readonly generatedAtIso: string
  readonly nodeVersion: string
  readonly platform: string
  readonly arch: string
  readonly cpuModel: string
  readonly cpuLogicalCount: number
  readonly totalMemoryGB: number
  readonly metadata: Readonly<Record<string, string | number | boolean | null>>
}

const ALLOWED_STAGE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const PATH_LIKE_RE = /[\\/]|^[A-Za-z]:/

/**
 * Sanitizes stage labels so callers cannot accidentally embed filesystem paths or user text.
 */
export function sanitizeStageName(raw: string): string {
  const trimmed = raw.trim()
  if (ALLOWED_STAGE_NAME_RE.test(trimmed)) return trimmed
  if (PATH_LIKE_RE.test(trimmed)) {
    const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 8)
    return `redacted_path_${hash}`
  }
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
    p99: toMs(hist.percentile(99)),
    max: toMs(hist.max),
    sampleCount: hist.count
  }
}

function inferCategory(safeStage: string, explicit?: StagePerfCategory): StagePerfCategory {
  if (explicit) return explicit
  if (/fixture|gen_|seed_/i.test(safeStage)) return 'fixture'
  if (/independent_sha|verify_/i.test(safeStage)) return 'verify'
  return 'app'
}

/**
 * Lightweight, privacy-safe profiler that measures wall duration, peak memory (with
 * mid-stage sampling), throughput, stalls, and per-stage Node event-loop delay
 * without storing any user paths or content.
 */
export class StagePerfProfiler {
  private readonly samples: StagePerfSample[] = []
  private readonly resolutionMs: number
  private readonly memSampleIntervalMs: number

  public constructor(
    options: { readonly resolutionMs?: number; readonly memSampleIntervalMs?: number } = {}
  ) {
    const res = options.resolutionMs ?? 10
    this.resolutionMs = Number.isFinite(res) && res >= 1 ? Math.floor(res) : 10
    const memInt = options.memSampleIntervalMs ?? 50
    this.memSampleIntervalMs = Number.isFinite(memInt) && memInt >= 10 ? Math.floor(memInt) : 50
  }

  public async measure<T>(
    stage: string,
    fn: () => Promise<T> | T,
    metadata?: StageRunMetadata
  ): Promise<T> {
    const safeStage = sanitizeStageName(stage)
    const category = inferCategory(safeStage, metadata?.category)
    const hist = monitorEventLoopDelay({ resolution: this.resolutionMs })
    hist.enable()
    const memStart = process.memoryUsage()
    let rssPeak = memStart.rss
    let heapUsedPeak = memStart.heapUsed
    let externalPeak = memStart.external
    let stallsOver50Ms = 0
    let stallsOver250Ms = 0
    let maxObservedTickStallMs = 0
    let lastTickMs = performance.now()

    const timer = setInterval(() => {
      const now = performance.now()
      const delta = now - lastTickMs
      const stallMs = delta - this.memSampleIntervalMs
      if (stallMs > maxObservedTickStallMs) maxObservedTickStallMs = stallMs
      if (stallMs >= 250) stallsOver250Ms += 1
      if (stallMs >= 50) stallsOver50Ms += 1
      lastTickMs = now
      const m = process.memoryUsage()
      if (m.rss > rssPeak) rssPeak = m.rss
      if (m.heapUsed > heapUsedPeak) heapUsedPeak = m.heapUsed
      if (m.external > externalPeak) externalPeak = m.external
    }, this.memSampleIntervalMs)
    timer.unref?.()

    const startMs = performance.now()
    try {
      return await fn()
    } finally {
      clearInterval(timer)
      const durationMs = Math.max(0, Math.round(performance.now() - startMs))
      hist.disable()
      const memEnd = process.memoryUsage()
      if (memEnd.rss > rssPeak) rssPeak = memEnd.rss
      if (memEnd.heapUsed > heapUsedPeak) heapUsedPeak = memEnd.heapUsed
      if (memEnd.external > externalPeak) externalPeak = memEnd.external

      const finalStallMs = performance.now() - lastTickMs - this.memSampleIntervalMs
      if (finalStallMs > maxObservedTickStallMs) maxObservedTickStallMs = finalStallMs
      if (finalStallMs >= 250) stallsOver250Ms += 1
      if (finalStallMs >= 50) stallsOver50Ms += 1

      const eld = readHistogram(hist)
      const zeroTickStage = eld.sampleCount === 0
      const syncBlockedFullStage = zeroTickStage && durationMs >= this.resolutionMs
      const effectiveMaxBlockMs = Math.max(
        eld.max,
        syncBlockedFullStage ? durationMs : 0,
        Number(Math.max(0, maxObservedTickStallMs).toFixed(2))
      )

      if (effectiveMaxBlockMs >= 50) stallsOver50Ms = Math.max(stallsOver50Ms, 1)
      if (effectiveMaxBlockMs >= 250) stallsOver250Ms = Math.max(stallsOver250Ms, 1)

      const itemCount =
        typeof metadata?.itemCount === 'number' && Number.isFinite(metadata.itemCount)
          ? Math.max(0, Math.floor(metadata.itemCount))
          : undefined
      const byteCount =
        typeof metadata?.byteCount === 'number' && Number.isFinite(metadata.byteCount)
          ? Math.max(0, Math.floor(metadata.byteCount))
          : undefined
      const opCount =
        typeof metadata?.opCount === 'number' && Number.isFinite(metadata.opCount)
          ? Math.max(0, Math.floor(metadata.opCount))
          : undefined
      const durationSec = durationMs > 0 ? durationMs / 1000 : 0
      const itemsPerSec =
        itemCount !== undefined && durationSec > 0
          ? Number((itemCount / durationSec).toFixed(1))
          : undefined
      const mibPerSec =
        byteCount !== undefined && durationSec > 0
          ? Number((byteCount / (1024 * 1024) / durationSec).toFixed(2))
          : undefined

      const sample: StagePerfSample = {
        stage: safeStage,
        category,
        durationMs,
        ...(itemCount !== undefined ? { itemCount } : {}),
        ...(byteCount !== undefined ? { byteCount } : {}),
        ...(opCount !== undefined ? { opCount } : {}),
        ...(itemsPerSec !== undefined ? { itemsPerSec } : {}),
        ...(mibPerSec !== undefined ? { mibPerSec } : {}),
        syncBlockedFullStage,
        zeroTickStage,
        effectiveMaxBlockMs,
        stallsOver50Ms,
        stallsOver250Ms,
        eventLoopDelayMs: eld,
        memoryMB: {
          rssStart: toMB(memStart.rss),
          rssPeak: toMB(rssPeak),
          rssEnd: toMB(memEnd.rss),
          heapUsedStart: toMB(memStart.heapUsed),
          heapUsedPeak: toMB(heapUsedPeak),
          heapUsedEnd: toMB(memEnd.heapUsed),
          externalPeak: toMB(externalPeak)
        }
      }
      this.samples.push(sample)
    }
  }

  public getSamples(): readonly StagePerfSample[] {
    return this.samples.slice()
  }

  public getWorstStage(filterCategory?: StagePerfCategory): StagePerfSample | null {
    let worst: StagePerfSample | null = null
    for (const s of this.samples) {
      if (filterCategory && s.category !== filterCategory) continue
      if (!worst || s.effectiveMaxBlockMs > worst.effectiveMaxBlockMs) {
        worst = s
      }
    }
    return worst
  }

  public getSummary(): StagePerfSummary {
    const worst = this.getWorstStage()
    const worstApp = this.getWorstStage('app')
    return {
      stageCount: this.samples.length,
      totalDurationMs: this.samples.reduce((sum, s) => sum + s.durationMs, 0),
      appDurationMs: this.samples
        .filter((s) => s.category === 'app')
        .reduce((sum, s) => sum + s.durationMs, 0),
      fixtureDurationMs: this.samples
        .filter((s) => s.category === 'fixture')
        .reduce((sum, s) => sum + s.durationMs, 0),
      verifyDurationMs: this.samples
        .filter((s) => s.category === 'verify')
        .reduce((sum, s) => sum + s.durationMs, 0),
      worstStage: worst?.stage ?? null,
      worstAppStage: worstApp?.stage ?? null,
      worstEventLoopDelayMaxMs: worst?.effectiveMaxBlockMs ?? 0,
      worstAppEventLoopDelayMaxMs: worstApp?.effectiveMaxBlockMs ?? 0,
      stages: this.getSamples()
    }
  }

  public toJsonReport(
    metadata: Readonly<Record<string, string | number | boolean | null>> = {}
  ): StagePerfJsonReport {
    const cpuList = cpus()
    return {
      ...this.getSummary(),
      generatedAtIso: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpuList[0]?.model?.trim() || 'unknown',
      cpuLogicalCount: cpuList.length,
      totalMemoryGB: Number((totalmem() / 1024 ** 3).toFixed(2)),
      metadata
    }
  }

  public reset(): void {
    this.samples.length = 0
  }
}
