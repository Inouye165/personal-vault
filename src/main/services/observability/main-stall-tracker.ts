/**
 * Lightweight main-process stall attribution tracker.
 * Completely zero-overhead (no-op closures) unless enabled via PV_TEST_PERF_LOG=1.
 */

export interface MainStallSnapshot {
  readonly activeOps: readonly string[]
  readonly recentOps: readonly string[]
  readonly stallOver250ms: boolean
  readonly stallOver1000ms: boolean
}

export interface MainStallTracker {
  readonly enabled: boolean
  begin: (opLabel: string) => () => void
  snapshotAndReset: (maxLoopDelayMs: number) => MainStallSnapshot
}

const NOOP_END = (): void => {}
const EMPTY_SNAPSHOT: MainStallSnapshot = {
  activeOps: [],
  recentOps: [],
  stallOver250ms: false,
  stallOver1000ms: false
}

export function createMainStallTracker(enabled: boolean): MainStallTracker {
  if (!enabled) {
    return {
      enabled: false,
      begin: () => NOOP_END,
      snapshotAndReset: () => EMPTY_SNAPSHOT
    }
  }

  const activeCounts = new Map<string, number>()
  const recentSet = new Set<string>()
  const MAX_RECENT = 32

  return {
    enabled: true,
    begin(opLabel: string): () => void {
      const label = opLabel.slice(0, 80)
      activeCounts.set(label, (activeCounts.get(label) ?? 0) + 1)
      if (recentSet.has(label)) {
        recentSet.delete(label)
      } else if (recentSet.size >= MAX_RECENT) {
        const oldest = recentSet.values().next().value
        if (oldest !== undefined) recentSet.delete(oldest)
      }
      recentSet.add(label)
      let ended = false
      return () => {
        if (ended) return
        ended = true
        const next = (activeCounts.get(label) ?? 1) - 1
        if (next <= 0) {
          activeCounts.delete(label)
        } else {
          activeCounts.set(label, next)
        }
      }
    },
    snapshotAndReset(maxLoopDelayMs: number): MainStallSnapshot {
      const activeOps = Array.from(activeCounts.keys())
      const recentOps = Array.from(recentSet)
      recentSet.clear()
      return {
        activeOps,
        recentOps,
        stallOver250ms: maxLoopDelayMs >= 250,
        stallOver1000ms: maxLoopDelayMs >= 1000
      }
    }
  }
}

let globalMainStallTracker: MainStallTracker = createMainStallTracker(false)

export function setGlobalMainStallTracker(tracker: MainStallTracker): void {
  globalMainStallTracker = tracker
}

export function getGlobalMainStallTracker(): MainStallTracker {
  return globalMainStallTracker
}

export async function trackMainOp<T>(opLabel: string, fn: () => Promise<T>): Promise<T> {
  const end = globalMainStallTracker.begin(opLabel)
  try {
    return await fn()
  } finally {
    end()
  }
}
