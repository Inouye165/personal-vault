// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import sharp from 'sharp'

const readdirTracker = vi.hoisted(() => ({ count: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      readdirTracker.count++
      return actual.readdirSync(...args)
    }) as typeof actual.readdirSync
  }
})

import { AppWorkerBudget } from '../../src/main/services/worker-budget'
import { OnnxMediaWorkerClient } from '../../src/main/services/onnx/media-inference-client'
import { ThumbnailDiskCache } from '../../src/main/services/thumbnails/cache'
import { CatalogDatabase } from '../../src/main/services/catalog'
import { DocumentClassificationRepository } from '../../src/main/services/catalog/document-classification-repository'
import { DETERMINISTIC_RULE_VERSION } from '../../src/main/services/documents/classification/rules'
import { AutoVideoIndexScheduler } from '../../src/main/services/video/auto-video-index-scheduler'
import { AutoDocumentProcessingScheduler } from '../../src/main/services/documents/auto-document-scheduler'
import type { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'
import type { DocumentExtractionProgressDto } from '../../src/shared/validation/ipc-schemas'
import type { DocumentOcrProgress } from '../../src/main/services/documents/ocr/coordinator'
import type { DocumentSemanticProgress } from '../../src/main/services/documents/semantic/coordinator'

describe('Batch 4 Parts E & F — AppWorkerBudget', () => {
  it('prioritizes interactive waiters over background waiters and yields at least 1 slot when maxLiveWorkers >= 3', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 3,
      maxQueued: 16,
      maxInteractiveConsecutive: 4
    })

    // Hold all 3 slots with background work
    const bg1 = await budget.acquireSlot({ priority: 'background', label: 'bg1' })
    const bg2 = await budget.acquireSlot({ priority: 'background', label: 'bg2' })
    const bg3 = await budget.acquireSlot({ priority: 'background', label: 'bg3' })

    // Queue a background waiter first, then an interactive waiter
    const order: string[] = []
    const bg4Promise = budget.acquireSlot({ priority: 'background', label: 'bg4' }).then((r) => {
      order.push('bg4')
      return r
    })
    const int1Promise = budget.acquireSlot({ priority: 'interactive', label: 'int1' }).then((r) => {
      order.push('int1')
      return r
    })

    expect(budget.getMetrics().waitingBackground).toBe(1)
    expect(budget.getMetrics().waitingInteractive).toBe(1)

    // Release 1 slot -> at live=2 with interactive pending, bg4 MUST yield to int1
    budget.releaseSlot(bg1)
    const int1 = await int1Promise
    expect(order).toEqual(['int1'])

    // Queue a 2nd interactive waiter, release bg2 -> int2 still beats bg4
    const int2Promise = budget.acquireSlot({ priority: 'interactive', label: 'int2' }).then((r) => {
      order.push('int2')
      return r
    })
    budget.releaseSlot(bg2)
    const int2 = await int2Promise
    expect(order).toEqual(['int1', 'int2'])

    // Release remaining interactive & bg3 so bg4 completes
    budget.releaseSlot(int1)
    const bg4 = await bg4Promise
    expect(order).toEqual(['int1', 'int2', 'bg4'])

    budget.releaseSlot(int2)
    budget.releaseSlot(bg3)
    budget.releaseSlot(bg4)

    const metrics = budget.getMetrics()
    expect(metrics.liveWorkers).toBe(0)
    expect(metrics.reserved).toBe(0)
    expect(metrics.waitingInteractive).toBe(0)
    expect(metrics.waitingBackground).toBe(0)
    expect(metrics.peakLiveWorkers).toBe(3)
    expect(metrics.totalGrantedInteractive).toBe(2)
    expect(metrics.totalGrantedBackground).toBe(4)
    expect(metrics.rejectedCount).toBe(0)
  })

  it('prevents background starvation via maxInteractiveConsecutive', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 1,
      maxQueued: 16,
      maxInteractiveConsecutive: 4
    })

    const grantedOrder: string[] = []
    const first = await budget.acquireSlot({ priority: 'interactive', label: 'i1' })
    grantedOrder.push('i1')

    const bgPromise = budget.acquireSlot({ priority: 'background', label: 'bg' }).then((r) => {
      grantedOrder.push('bg')
      return r
    })

    const queuedInteractive: Promise<void>[] = []
    for (let i = 2; i <= 5; i++) {
      const label = `i${i}`
      queuedInteractive.push(
        budget.acquireSlot({ priority: 'interactive', label }).then((r) => {
          grantedOrder.push(label)
          budget.releaseSlot(r)
        })
      )
    }

    // Release first slot -> i2, i3, i4 run (consecutive hits 4), then bg MUST run before i5
    budget.releaseSlot(first)
    const bgRes = await bgPromise
    budget.releaseSlot(bgRes)
    await Promise.all(queuedInteractive)

    expect(grantedOrder).toEqual(['i1', 'i2', 'i3', 'i4', 'bg', 'i5'])
  })

  it('enforces bounded waiter queue and supports AbortSignal cancellation', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 2 })
    const holder = await budget.acquireSlot({ priority: 'interactive' })

    const ac = new AbortController()
    const w1 = budget.acquireSlot({ priority: 'background', signal: ac.signal })
    const w2 = budget.acquireSlot({ priority: 'background' })

    // Queue is now full (2/2) -> 3rd waiter must reject and increment rejectedCount
    await expect(budget.acquireSlot({ priority: 'background' })).rejects.toThrow(/queue full/i)
    expect(budget.getMetrics().rejectedCount).toBe(1)

    // Pre-aborted signal rejects immediately
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      budget.acquireSlot({ priority: 'interactive', signal: preAborted.signal })
    ).rejects.toThrow(/aborted/i)

    // Aborting queued waiter removes it and allows w2 to acquire when holder releases
    ac.abort()
    await expect(w1).rejects.toThrow(/aborted/i)
    expect(budget.getMetrics().waitingBackground).toBe(1)

    budget.releaseSlot(holder)
    const res2 = await w2
    budget.releaseSlot(res2)
    expect(budget.getMetrics().reserved).toBe(0)
  })

  it('preserves backward-compatible tryReserve/promote/releaseReservation API', () => {
    const budget = new AppWorkerBudget(2)
    expect(budget.getMaxLiveWorkers()).toBe(2)

    const r1 = budget.tryReserve()
    const r2 = budget.tryReserve()
    expect(r1).not.toBeNull()
    expect(r2).not.toBeNull()
    expect(budget.tryReserve()).toBeNull()
    expect(budget.getReservedCount()).toBe(2)
    expect(budget.getLiveCount()).toBe(2)

    const fakeWorker = new EventEmitter() as unknown as Worker
    budget.promote(r1!, fakeWorker)
    expect(budget.getReservedCount()).toBe(1)
    expect(budget.getWorkerCount()).toBe(1)
    expect(budget.getLiveCount()).toBe(2)

    fakeWorker.emit('exit', 0)
    expect(budget.getWorkerCount()).toBe(0)
    expect(budget.getLiveCount()).toBe(1)

    budget.releaseReservation(r2!)
    expect(budget.getReservedCount()).toBe(0)
    expect(budget.getLiveCount()).toBe(0)
  })

  it('handles throwing getExternalLiveWorkers without throwing synchronously or stranding waiters on exit', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 8 })
    const throwingExt = () => {
      throw new Error('external count unavailable')
    }

    expect(budget.getLiveCount(throwingExt)).toBe(0)
    expect(budget.getMetrics(throwingExt).liveWorkers).toBe(0)

    const r1 = await budget.acquireSlot({ priority: 'interactive', label: 'holder' })
    const worker = new EventEmitter() as unknown as Worker
    budget.promote(r1, worker)

    let shouldThrow = false
    const flakyWaiter = budget.acquireSlot({
      priority: 'interactive',
      label: 'flaky',
      getExternalLiveWorkers: () => {
        if (shouldThrow) throw new Error('boom on exit drain')
        return 0
      }
    })
    const healthyWaiter = budget.acquireSlot({
      priority: 'interactive',
      label: 'healthy',
      getExternalLiveWorkers: () => 0
    })

    // Arm the throw right before the worker exits
    shouldThrow = true
    worker.emit('exit', 0)

    await expect(flakyWaiter).rejects.toThrow(/boom on exit drain/)
    const granted = await healthyWaiter
    expect(granted.label).toBe('healthy')
    budget.releaseSlot(granted)
    expect(budget.getMetrics().liveWorkers).toBe(0)
    expect(budget.getMetrics().reserved).toBe(0)
  })

  it('ignores promote() for an already-released reservation', () => {
    const budget = new AppWorkerBudget(2)
    const r = budget.tryReserve()!
    budget.releaseReservation(r)

    const fakeWorker = new EventEmitter() as unknown as Worker
    budget.promote(r, fakeWorker)
    expect(budget.getWorkerCount()).toBe(0)
    expect(budget.getLiveCount()).toBe(0)
  })
})

describe('Batch 4 Part E — ThumbnailDiskCache incremental LRU & validation cache', () => {
  let tempDir: string
  let cacheDir: string
  let validWebp: Buffer

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-batch4-cache-'))
    cacheDir = join(tempDir, 'thumbnails')
    validWebp = await sharp({
      create: { width: 12, height: 12, channels: 3, background: { r: 20, g: 40, b: 60 } }
    })
      .webp()
      .toBuffer()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('avoids repeated O(N) readdirSync scans across steady-state puts and LRU evictions', async () => {
    const cache = new ThumbnailDiskCache({
      cacheDir,
      maxSizeBytes: validWebp.length * 3,
      validateBuffer: false
    })
    cache.initialize()

    readdirTracker.count = 0
    const key1 = '1'.repeat(64)
    const key2 = '2'.repeat(64)
    const key3 = '3'.repeat(64)
    const key4 = '4'.repeat(64)
    const key5 = '5'.repeat(64)

    await cache.put(key1, validWebp)
    await cache.put(key2, validWebp)
    await cache.put(key3, validWebp)

    // Touch key1 so key2 becomes the LRU victim
    expect(await cache.get(key1)).not.toBeNull()

    // Adding key4 and key5 must evict key2 then key3 using the incremental index (zero readdirSync!)
    await cache.put(key4, validWebp)
    await cache.put(key5, validWebp)

    expect(readdirTracker.count).toBe(0)
    expect(await cache.get(key1)).not.toBeNull()
    expect(await cache.get(key2)).toBeNull()
    expect(await cache.get(key3)).toBeNull()
    expect(await cache.get(key4)).not.toBeNull()
    expect(await cache.get(key5)).not.toBeNull()
  })

  it('still rejects dynamic source root / vault overlap immediately despite cached validation', async () => {
    let sourceRoots = [join(tempDir, 'source-a')]
    let vaultPath: string | null = null
    mkdirSync(sourceRoots[0]!, { recursive: true })

    const cache = new ThumbnailDiskCache({
      cacheDir,
      maxSizeBytes: 1024 * 1024,
      sourceRoots: () => sourceRoots,
      vaultPath: () => vaultPath,
      validateBuffer: false
    })
    const key = 'a'.repeat(64)
    await cache.put(key, validWebp)
    expect(await cache.get(key)).not.toBeNull()

    // Swap source root to overlap cacheDir -> must throw immediately
    sourceRoots = [cacheDir]
    await expect(cache.get(key)).rejects.toThrow(/overlap/i)

    // Revert source root, swap vaultPath to overlap -> must throw immediately
    sourceRoots = [join(tempDir, 'source-a')]
    vaultPath = cacheDir
    await expect(cache.put(key, validWebp)).rejects.toThrow(/overlap/i)
  })

  it('skips LRU touch in get() when key is deleted while validation is awaiting I/O', async () => {
    const setupCache = new ThumbnailDiskCache({
      cacheDir,
      maxSizeBytes: validWebp.length * 4,
      validateBuffer: false
    })
    setupCache.initialize()

    const key = 'b'.repeat(64)
    await setupCache.put(key, validWebp)

    let releaseSecond!: () => void
    let startedSecond!: () => void
    const secondStarted = new Promise<void>((r) => {
      startedSecond = r
    })
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r
    })
    const racingCache = new ThumbnailDiskCache({
      cacheDir,
      maxSizeBytes: validWebp.length * 4,
      validateBuffer: async () => {
        startedSecond()
        await secondGate
        return { width: 12, height: 12 }
      }
    })
    racingCache.initialize()

    const getPromise = racingCache.get(key)
    await secondStarted
    racingCache.delete(key)
    releaseSecond()

    const buf = await getPromise
    expect(buf).not.toBeNull()
    // Deleted key must NOT have been resurrected in lruIndex
    const internalIndex = (racingCache as unknown as { lruIndex: Map<string, unknown> }).lruIndex
    expect(internalIndex.has(key)).toBe(false)
    expect((racingCache as unknown as { totalBytes: number }).totalBytes).toBe(0)
  })

  it('serializes cleanupStagingFiles() with concurrent put() operations', async () => {
    const cache = new ThumbnailDiskCache({
      cacheDir,
      maxSizeBytes: validWebp.length * 10,
      validateBuffer: false
    })
    cache.initialize()

    const key = 'c'.repeat(64)
    await Promise.all([cache.put(key, validWebp), cache.cleanupStagingFiles()])
    expect(await cache.get(key)).not.toBeNull()
    expect((cache as unknown as { stagingBytes: number }).stagingBytes).toBe(0)
  })
})

describe('Batch 4 — OnnxMediaWorkerClient single-flight release', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-batch4-onnx-sf-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('awaits full worker termination before spawning a new worker and deduplicates concurrent release()', async () => {
    const logPath = join(tempDir, 'events.log')
    const workerScript = join(tempDir, 'mock-onnx-worker.cjs')
    writeFileSync(
      workerScript,
      `
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const logPath = ${JSON.stringify(logPath)};
const pidId = Math.random().toString(16).slice(2, 8);
fs.appendFileSync(logPath, 'spawn:' + pidId + '\\n');
parentPort.on('message', (msg) => {
  if (msg.type === 'release') {
    fs.appendFileSync(logPath, 'release_start:' + pidId + '\\n');
    setTimeout(() => {
      fs.appendFileSync(logPath, 'release_end:' + pidId + '\\n');
      parentPort.postMessage({ id: msg.id, ok: true, result: null });
    }, 120);
    return;
  }
  parentPort.postMessage({ id: msg.id, ok: true, result: new Float32Array([1, 2, 3]) });
});
`,
      'utf8'
    )

    const client = new OnnxMediaWorkerClient({
      workerScriptPath: workerScript,
      idleReleaseMs: 60_000,
      releaseTimeoutMs: 2_000
    })

    const first = await client.embedClipText(tempDir, 'first query')
    expect(first).not.toBeNull()
    expect(client.isWorkerActive()).toBe(true)

    // Trigger two concurrent release() calls and an inference request while release is in flight
    const rel1 = client.release()
    const rel2 = client.release()
    const secondPromise = client.embedClipText(tempDir, 'second query')

    const [, , second] = await Promise.all([rel1, rel2, secondPromise])
    expect(second).not.toBeNull()
    await client.shutdown()

    expect(existsSync(logPath)).toBe(true)
    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/)
    expect(lines.filter((l) => l.startsWith('spawn:'))).toHaveLength(2)
    expect(lines.filter((l) => l.startsWith('release_start:'))).toHaveLength(2)
    const firstSpawn = lines[0]!
    const firstId = firstSpawn.split(':')[1]!
    const firstReleaseEndIdx = lines.indexOf(`release_end:${firstId}`)
    const secondSpawnIdx = lines.findIndex((l, i) => i > 0 && l.startsWith('spawn:'))
    expect(firstReleaseEndIdx).toBeGreaterThan(-1)
    expect(secondSpawnIdx).toBeGreaterThan(firstReleaseEndIdx)
  })
})

describe('Batch 4 Part E — DocumentRepository.getDocumentsPage batched classification parity', () => {
  let tempDir: string
  let catalog: CatalogDatabase

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-batch4-doc-repo-'))
    catalog = CatalogDatabase.open({ catalogPath: join(tempDir, 'catalog.db') })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns 100% identical effective classifications to per-row lookups without N+1 queries', () => {
    const sourceRoot = join(tempDir, 'docs')
    const fileEntries = Array.from({ length: 12 }, (_, idx) => ({
      originalPath: join(sourceRoot, `doc_${idx}.txt`),
      fileName: `doc_${idx}.txt`,
      extension: '.txt',
      category: 'document' as const,
      byteSize: 100 + idx,
      birthtimeMs: 1_690_000_000_000 + idx * 1000,
      mtimeMs: 1_695_000_000_000 + idx * 1000,
      discoveredAtMs: 1_700_000_000_000
    }))
    catalog.persistDiscoveryBatch(sourceRoot, fileEntries)

    const db = catalog.getRawDatabaseForTesting()
    const clsRepo = new DocumentClassificationRepository({
      getDb: () => db,
      getCatalogPath: () => join(tempDir, 'catalog.db')
    })

    const docRows = db.prepare('SELECT id FROM file_locations ORDER BY id ASC;').all() as Array<{
      id: number
    }>

    // Seed mixed classification states: classified+labels, clutter+force_keep override, and stale override
    for (let i = 0; i < docRows.length; i++) {
      const id = docRows[i]!.id
      const candidate = clsRepo.getCandidateForLocation(id)!
      if (i % 3 === 0) {
        clsRepo.commitClassificationResult({
          fileLocationId: id,
          expectedDiscoveryObservationId: candidate.row.discovery_observation_id,
          expectedContentRevision: candidate.resolved.contentRevision,
          expectedNativeExtractionId: candidate.resolved.nativeExtractionId,
          expectedOcrExtractionId: candidate.resolved.ocrExtractionId,
          expectedNormalizedInputSha256: candidate.resolved.normalizedInputSha256,
          sourceRootPath: sourceRoot,
          resolved: candidate.resolved,
          row: candidate.row,
          result: {
            textSourceKind: candidate.resolved.textSourceKind,
            classifierKind: 'deterministic_rules',
            ruleVersion: DETERMINISTIC_RULE_VERSION,
            purposeStatus: 'classified',
            originStatus: 'classified',
            purposeLabels: ['receipts'],
            originLabels: ['personal'],
            confidenceBand: 'high',
            uncertaintyReason: null,
            uncertaintyReasons: [],
            totalNormalizedChars: 120,
            inspectedHeadChars: 120,
            inspectedTailChars: 0,
            omittedChars: 0,
            headRange: { startChar: 0, endChar: 120 },
            omittedRange: null,
            tailRange: null,
            tailEnteredInsideFence: false,
            unclosedFenceAtEof: false,
            fenceCount: 0,
            fencedLineCount: 0,
            fenceLanguages: [],
            isClutterCandidate: false,
            hasPersonalVeto: true,
            evidence: [
              {
                axis: 'purpose',
                targetLabel: 'receipts',
                family: 'test_family',
                ruleId: 'test_rule',
                weight: 1,
                summary: 'Matched receipt test fixture'
              }
            ]
          }
        })
      } else if (i % 3 === 1) {
        // Stale override row (is_current = 0, not explicit reset)
        db.prepare(
          `INSERT INTO document_classification_overrides (
             file_location_id, discovery_observation_id, content_sha256,
             observed_byte_size, observed_mtime_ms, content_revision,
             purpose_labels_json, origin_labels_json, clutter_override, override_version,
             is_current, created_at_ms, updated_at_ms
           ) VALUES (?, ?, '', ?, ?, ?, ?, NULL, 'force_clutter', 1, 0, ?, ?);`
        ).run(
          id,
          candidate.row.discovery_observation_id,
          candidate.row.byte_size,
          candidate.row.filesystem_mtime_ms,
          candidate.resolved.contentRevision,
          JSON.stringify(['instructions']),
          Date.now(),
          Date.now()
        )
      } else if (i === 2) {
        // Active force_keep override
        db.prepare(
          `INSERT INTO document_classification_overrides (
             file_location_id, discovery_observation_id, content_sha256,
             observed_byte_size, observed_mtime_ms, content_revision,
             purpose_labels_json, origin_labels_json, clutter_override, override_version,
             is_current, created_at_ms, updated_at_ms
           ) VALUES (?, ?, '', ?, ?, ?, NULL, NULL, 'force_keep', 2, 1, ?, ?);`
        ).run(
          id,
          candidate.row.discovery_observation_id,
          candidate.row.byte_size,
          candidate.row.filesystem_mtime_ms,
          candidate.resolved.contentRevision,
          Date.now(),
          Date.now()
        )
      }
    }

    const prepareSpy = vi.spyOn(db, 'prepare')
    const page = catalog.getDocumentsPage({ offset: 0, limit: 50, clutterFilter: 'show_all' })
    const prepareCalls = prepareSpy.mock.calls.length
    prepareSpy.mockRestore()

    expect(page.items).toHaveLength(12)
    // Constant query count (count + hiddenCount + rows + batch candidate/cls/labels/overrides) << 12 * 5
    expect(prepareCalls).toBeLessThanOrEqual(10)

    // Parity check against per-row getEffectiveDocumentClassification
    for (const item of page.items) {
      const expectedEff = clsRepo.getEffectiveDocumentClassification(item.fileLocationId)
      const expectedSummary = expectedEff
        ? clsRepo.toEffectiveClassificationSummary(expectedEff, false)
        : undefined
      expect(item.classification).toEqual(expectedSummary)
    }
  })
})

describe('Batch 4 Part F — cooperative shouldYield on background schedulers', () => {
  it('AutoVideoIndexScheduler yields immediately when shouldYield returns true', async () => {
    const indexPendingVideos = vi.fn(async () => ({
      toolsAvailable: true,
      modelReady: true,
      processedVideos: 1,
      indexedVideos: 1,
      skippedVideos: 0,
      coverage: { pendingVideos: 0, pendingIdentityVideos: 0 }
    }))
    let yielding = true
    const scheduler = new AutoVideoIndexScheduler({
      videoVisualIndexService: { indexPendingVideos } as unknown as VideoVisualIndexService,
      idleIntervalMs: 50,
      yieldDelayMs: 50,
      shouldYield: () => yielding
    })

    const res1 = await scheduler.runPass()
    expect(res1.stoppedReason).toBe('yielded')
    expect(indexPendingVideos).not.toHaveBeenCalled()

    await scheduler.shutdown()
    yielding = false
    expect(indexPendingVideos).not.toHaveBeenCalled()
  })

  it('AutoDocumentProcessingScheduler yields before starting heavy pipeline stages and cleans up timer on dispose', async () => {
    const startExtraction = vi.fn(
      async () => ({ status: 'completed' }) as unknown as DocumentExtractionProgressDto
    )
    const startOcr = vi.fn(async () => ({ status: 'completed' }) as unknown as DocumentOcrProgress)
    const startIndexing = vi.fn(async () => null)

    const scheduler = new AutoDocumentProcessingScheduler({
      extractionCoordinator: {
        startExtraction,
        onProgress: () => () => {}
      },
      ocrCoordinator: {
        startOcr,
        getProgress: () => ({ status: 'idle' }) as unknown as DocumentOcrProgress,
        onProgress: () => () => {}
      },
      ocrModelManager: { getStatus: () => ({ state: 'ready' }) },
      semanticCoordinator: {
        startIndexing,
        getProgress: () => ({ status: 'completed' }) as unknown as DocumentSemanticProgress,
        onProgress: () => () => {}
      },
      semanticModelManager: { getStatus: () => ({ state: 'ready' }) },
      isCatalogClosed: () => false,
      shouldYield: () => true,
      yieldRetryMs: 50_000
    })

    await scheduler.triggerPipeline('scan_completed')
    expect(startExtraction).not.toHaveBeenCalled()
    expect(startOcr).not.toHaveBeenCalled()
    expect(startIndexing).not.toHaveBeenCalled()

    // Dispose cancels pending yield retry timer cleanly
    scheduler.dispose()
  })
})
