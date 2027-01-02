// @vitest-environment node
import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import {
  sanitizeStageName,
  StagePerfProfiler
} from '../../src/main/services/observability/stage-perf-profiler'

describe('StagePerfProfiler (B12 privacy-preserving observability)', () => {
  it('sanitizes stage names so file paths or sensitive strings are never stored verbatim', () => {
    expect(sanitizeStageName('catalog_populate')).toBe('catalog_populate')
    expect(sanitizeStageName('backup.transfer-1')).toBe('backup.transfer-1')
    const sanitized = sanitizeStageName('C:\\Users\\Ron\\Photos\\secret.jpg')
    expect(sanitized).not.toContain('\\')
    expect(sanitized).not.toContain(':')
    expect(sanitized.length).toBeLessThanOrEqual(64)
    expect(sanitizeStageName('   ')).toBe('unnamed_stage')
  })

  it('records separate per-stage timing, event-loop delay, memory, and identifies worst stage', async () => {
    const profiler = new StagePerfProfiler({ resolutionMs: 10 })

    const fastResult = await profiler.measure(
      'fast_async',
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return 42
      },
      { itemCount: 10, byteCount: 1024 }
    )
    expect(fastResult).toBe(42)

    await profiler.measure('sync_block', async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      const end = performance.now() + 80
      while (performance.now() < end) {
        // intentional short sync spin to verify histogram attribution
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 35))
    })

    const summary = profiler.getSummary()
    expect(summary.stageCount).toBe(2)
    expect(summary.stages[0]?.stage).toBe('fast_async')
    expect(summary.stages[0]?.itemCount).toBe(10)
    expect(summary.stages[0]?.byteCount).toBe(1024)
    expect(summary.stages[1]?.stage).toBe('sync_block')
    expect(summary.stages[1]?.durationMs).toBeGreaterThanOrEqual(60)
    expect(summary.stages[1]?.effectiveMaxBlockMs).toBeGreaterThanOrEqual(50)
    expect(summary.stages[1]?.eventLoopDelayMs.max).toBeGreaterThanOrEqual(50)
    expect(summary.worstStage).not.toBeNull()

    profiler.reset()
    expect(profiler.getSamples()).toEqual([])
  })

  it('flags 0-tick fully synchronous stages and ranks them in getWorstStage', async () => {
    const profiler = new StagePerfProfiler({ resolutionMs: 10 })
    await profiler.measure('small_async', async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    await profiler.measure('full_sync_block', () => {
      const end = Date.now() + 55
      while (Date.now() < end) {
        // intentional synchronous block with zero event-loop ticks
      }
    })

    const syncSample = profiler.getSamples().find((s) => s.stage === 'full_sync_block')!
    expect(syncSample.eventLoopDelayMs.sampleCount).toBe(0)
    expect(syncSample.zeroTickStage).toBe(true)
    expect(syncSample.syncBlockedFullStage).toBe(true)
    expect(syncSample.effectiveMaxBlockMs).toBeGreaterThanOrEqual(45)
    expect(syncSample.stallsOver50Ms).toBeGreaterThanOrEqual(1)
    expect(syncSample.memoryMB.rssPeak).toBeGreaterThanOrEqual(syncSample.memoryMB.rssStart)
    expect(profiler.getWorstStage()?.stage).toBe('full_sync_block')
    const report = profiler.toJsonReport({ preset: 'unit' })
    expect(report.stageCount).toBe(2)
    expect(report.cpuLogicalCount).toBeGreaterThan(0)
    expect(report.metadata.preset).toBe('unit')
  })

  it('separates fixture vs app vs verify categories and computes throughput', async () => {
    const profiler = new StagePerfProfiler({ resolutionMs: 10 })
    await profiler.measure(
      'fixture_seed',
      async () => {
        await new Promise((r) => setTimeout(r, 20))
      },
      { itemCount: 100, byteCount: 1024 * 1024, opCount: 100 }
    )
    const sample = profiler.getSamples()[0]!
    expect(sample.category).toBe('fixture')
    expect(sample.itemsPerSec).toBeGreaterThan(0)
    expect(sample.mibPerSec).toBeGreaterThan(0)
    expect(sample.opCount).toBe(100)
    expect(profiler.getSummary().fixtureDurationMs).toBeGreaterThanOrEqual(sample.durationMs)
    expect(profiler.getSummary().appDurationMs).toBe(0)
  })

  it('records a sample even when the measured stage throws', async () => {
    const profiler = new StagePerfProfiler({ resolutionMs: 10 })
    await expect(
      profiler.measure('failing_stage', async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(profiler.getSamples()).toHaveLength(1)
    expect(profiler.getSamples()[0]?.stage).toBe('failing_stage')
  })
})
