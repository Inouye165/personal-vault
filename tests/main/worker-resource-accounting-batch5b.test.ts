// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AppWorkerBudget,
  acquireWorkerBudgetSlot,
  computeHardwareResourceProfile
} from '../../src/main/services/worker-budget'
import {
  AuxiliaryWorkerLimiter,
  SubprocessResourceLimiter
} from '../../src/main/services/subprocess-budget'
import { OnnxMediaWorkerClient } from '../../src/main/services/onnx/media-inference-client'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { DocumentGalleryPreviewCoordinator } from '../../src/main/services/documents/gallery-preview-coordinator'
import { DocumentSemanticCoordinator } from '../../src/main/services/documents/semantic/coordinator'
import {
  HeicDecodeError,
  decodeHeicToRgba,
  openSharpFromImageBuffer
} from '../../src/main/services/thumbnails/heic-decoder'
import { PhotosDiagnosticsResponseSchema } from '../../src/shared/validation/ipc-schemas'

describe('Batch 5B: Worker and subprocess resource accounting', () => {
  const clients: OnnxMediaWorkerClient[] = []
  const tempDirs: string[] = []
  const dbs: CatalogDatabase[] = []

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.shutdown()
    }
    for (const db of dbs.splice(0)) {
      if (!db.isClosed()) db.close()
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('computes conservative hardware-adaptive profiles across low, standard, and high tiers', () => {
    const low = computeHardwareResourceProfile({ cpuCount: 2, totalMemoryMB: 4096 })
    expect(low.tier).toBe('low')
    expect(low.maxLiveWorkers).toBe(2)
    expect(low.maxConcurrentFfmpeg).toBe(1)
    expect(low.reserveInteractiveAtTwo).toBe(true)

    const std = computeHardwareResourceProfile({ cpuCount: 4, totalMemoryMB: 8192 })
    expect(std.tier).toBe('standard')
    expect(std.maxLiveWorkers).toBe(3)
    expect(std.maxConcurrentFfmpeg).toBe(1)
    expect(std.reserveInteractiveAtTwo).toBe(false)

    const high = computeHardwareResourceProfile({ cpuCount: 16, totalMemoryMB: 32768 })
    expect(high.tier).toBe('high')
    expect(high.maxLiveWorkers).toBe(3)
    expect(high.maxConcurrentFfmpeg).toBe(2)

    const override = computeHardwareResourceProfile({
      cpuCount: 16,
      totalMemoryMB: 32768,
      env: { PV_RESOURCE_PROFILE: 'low', PV_MAX_FFMPEG_CONCURRENCY: '1' }
    })
    expect(override.tier).toBe('low')
    expect(override.maxLiveWorkers).toBe(2)
    expect(override.maxConcurrentFfmpeg).toBe(1)
  })

  it('reserves 1 interactive slot on low-hardware AppWorkerBudget(2, reserveInteractiveAtTwo: true)', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 2, reserveInteractiveAtTwo: true })
    const r1 = await budget.acquireSlot({ priority: 'background', label: 'bg-1' })
    const interactiveP = budget.acquireSlot({ priority: 'interactive', label: 'int-1' })
    // Even though 1 slot is free, interactive waiter gets priority over a new background waiter
    const bg2P = budget.acquireSlot({ priority: 'background', label: 'bg-2' })

    const rInt = await interactiveP
    expect(rInt.priority).toBe('interactive')
    expect(budget.getReservedCount()).toBe(2)

    budget.releaseReservation(r1)
    budget.releaseReservation(rInt)
    const rBg2 = await bg2P
    expect(rBg2.priority).toBe('background')
    budget.releaseReservation(rBg2)
    expect(budget.getReservedCount()).toBe(0)
  })

  it('leaks zero slots across 100 rapid cancellations on AppWorkerBudget and SubprocessResourceLimiter', async () => {
    const budget = new AppWorkerBudget(2)
    const hold1 = await budget.acquireSlot({ priority: 'background', label: 'hold-1' })
    const hold2 = await budget.acquireSlot({ priority: 'background', label: 'hold-2' })

    for (let i = 0; i < 100; i++) {
      const ac = new AbortController()
      const p = budget.acquireSlot({ priority: 'background', signal: ac.signal, label: `c-${i}` })
      ac.abort()
      await expect(p).rejects.toThrow()
    }
    budget.releaseReservation(hold1)
    budget.releaseReservation(hold2)
    expect(budget.getReservedCount()).toBe(0)
    expect(budget.getMetrics().waitingBackground).toBe(0)

    const ff = new SubprocessResourceLimiter(1, 32)
    const fHold = await ff.acquire('background')
    for (let i = 0; i < 100; i++) {
      const ac = new AbortController()
      const p = ff.acquire('background', ac.signal)
      ac.abort()
      await expect(p).rejects.toThrow()
    }
    fHold()
    expect(ff.getMetrics().active).toBe(0)
    expect(ff.getMetrics().waitingBackground).toBe(0)
  })

  it('separates AuxiliaryWorkerLimiter and SubprocessResourceLimiter cleanly and kills tracked children on shutdown', async () => {
    const backupLim = new AuxiliaryWorkerLimiter({ label: 'BackupTest', maxConcurrent: 2 })
    const r1 = await backupLim.acquire('background')
    const r2 = await backupLim.acquire('interactive')
    expect(backupLim.getLiveCount()).toBe(2)
    const r3Promise = backupLim.acquire('interactive')
    r1()
    const r3 = await r3Promise
    r2()
    r3()
    expect(backupLim.getLiveCount()).toBe(0)
    expect(backupLim.getMetrics().peak).toBe(2)

    const ff = new SubprocessResourceLimiter(1, 8)
    let killedSignal: string | null = null
    const emitter = new EventEmitter()
    const fakeChild = Object.assign(emitter, {
      exitCode: null,
      killed: false,
      kill(sig?: string) {
        killedSignal = sig ?? 'SIGTERM'
        this.killed = true
        emitter.emit('exit', 1)
        return true
      }
    }) as unknown as ChildProcess
    ff.trackChild(fakeChild)
    expect(ff.getSubprocessMetrics().liveFfmpegChildren).toBe(1)
    expect(ff.shutdown()).toBe(1)
    expect(killedSignal).toBe('SIGKILL')
    expect(ff.getSubprocessMetrics().liveFfmpegChildren).toBe(0)
  })

  it('isolates caller abort from shared OnnxMediaWorkerClient worker budget and exposes diagnostics', async () => {
    const budget = new AppWorkerBudget(2)
    const client = new OnnxMediaWorkerClient({ workerBudget: budget, maxPendingRequests: 4 })
    clients.push(client)

    const diag = client.getDiagnostics()
    expect(diag.liveWorkers).toBe(0)
    expect(diag.pendingRequests).toBe(0)
    expect(await client.releaseIdleWorker()).toBe(false)

    // Pre-aborted caller never consumes budget or spawns worker
    const ac = new AbortController()
    ac.abort()
    await expect(client.embedClipText('missing-dir', 'test', ac.signal)).rejects.toThrow()
    expect(budget.getLiveCount()).toBe(0)
    expect(client.getDiagnostics().liveWorkers).toBe(0)
  })

  it('validates extended PhotosDiagnosticsResponseSchema with workerBreakdown and subprocessMetrics', () => {
    const parsed = PhotosDiagnosticsResponseSchema.parse({
      activeWorkers: 1,
      terminatingWorkers: 0,
      liveWorkers: 1,
      queuedJobs: 2,
      totalDecodes: 10,
      cacheHits: 8,
      cacheMisses: 2,
      totalAppLiveWorkers: 3,
      peakAppLiveWorkers: 4,
      workerBreakdown: {
        budgetLive: 2,
        budgetReserved: 0,
        budgetPeak: 3,
        budgetMaxLive: 3,
        budgetWaitingInteractive: 0,
        budgetWaitingBackground: 0,
        thumbnailLive: 1,
        semanticSearchLive: 0,
        docExtractionLive: 0,
        docOcrLive: 0,
        docSemanticLive: 0,
        docSearchLive: 0,
        docClassifyLive: 0,
        galleryPreviewLive: 0,
        peopleRecognitionLive: 0,
        onnxMediaLive: 1,
        backupWorkersLive: 1,
        backupWorkersPeak: 1,
        snapshotWorkersLive: 0,
        snapshotWorkersPeak: 1
      },
      subprocessMetrics: {
        activeFfmpeg: 1,
        liveFfmpegChildren: 1,
        peakFfmpeg: 2,
        totalFfmpegSpawns: 12,
        waitingFfmpeg: 0,
        maxConcurrentFfmpeg: 2
      }
    })
    expect(parsed.totalAppLiveWorkers).toBe(3)
    expect(parsed.workerBreakdown?.onnxMediaLive).toBe(1)
    expect(parsed.subprocessMetrics?.totalFfmpegSpawns).toBe(12)
  })

  it('retires DocumentGalleryPreviewCoordinator workers without leaking AppWorkerBudget slots', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pv-b5b-gprev-')))
    tempDirs.push(dir)
    const workerScript = join(dir, 'mock-preview-worker.cjs')
    writeFileSync(
      workerScript,
      `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (msg) => {
  if (msg && msg.type === 'shutdown') {
    parentPort.close();
    return;
  }
  parentPort.postMessage({ id: msg.id, ok: true, image: 'data:image/png;base64,AA==', text: null });
});
`,
      'utf8'
    )

    const db = CatalogDatabase.open({ catalogPath: ':memory:' })
    dbs.push(db)

    const pdfPath1 = join(dir, 'one.pdf')
    const pdfPath2 = join(dir, 'two.pdf')
    const pdfBytes = Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1')
    writeFileSync(pdfPath1, pdfBytes)
    writeFileSync(pdfPath2, pdfBytes)
    const st1 = statSync(pdfPath1)
    const st2 = statSync(pdfPath2)
    db.persistDiscoveryBatch(dir, [
      {
        originalPath: pdfPath1,
        fileName: 'one.pdf',
        extension: '.pdf',
        category: 'document',
        byteSize: pdfBytes.byteLength,
        birthtimeMs: st1.birthtimeMs,
        mtimeMs: st1.mtimeMs,
        discoveredAtMs: Date.now()
      },
      {
        originalPath: pdfPath2,
        fileName: 'two.pdf',
        extension: '.pdf',
        category: 'document',
        byteSize: pdfBytes.byteLength,
        birthtimeMs: st2.birthtimeMs,
        mtimeMs: st2.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    const doc1 = db.getFileLocationByPath(pdfPath1)!
    const doc2 = db.getFileLocationByPath(pdfPath2)!

    const budget = new AppWorkerBudget(2)
    const coord = new DocumentGalleryPreviewCoordinator({
      catalog: db,
      workerBudget: budget,
      workerScriptPath: workerScript,
      idleWorkerTimeoutMs: 0
    })

    try {
      await coord.getDocumentTile({ fileLocationId: doc1.id })
      expect(budget.getWorkerCount()).toBe(1)
      expect(budget.getLiveWorkerLabels()).toEqual(['document-gallery-preview'])
      expect(await coord.releaseIdleWorker()).toBe(true)
      expect(budget.getWorkerCount()).toBe(0)
      expect(budget.getLiveCount()).toBe(0)
      expect(budget.getLiveWorkerLabels()).toEqual([])

      await coord.getDocumentTile({ fileLocationId: doc2.id })
      expect(budget.getWorkerCount()).toBe(1)
      expect(await coord.releaseIdleWorker()).toBe(true)
      expect(budget.getWorkerCount()).toBe(0)
      expect(budget.getLiveCount()).toBe(0)

      const slot = await budget.acquireSlot({ priority: 'interactive', label: 'post-retire' })
      expect(slot.priority).toBe('interactive')
      budget.releaseReservation(slot)
      expect(budget.getLiveCount()).toBe(0)
    } finally {
      await coord.shutdown()
    }
  })

  it('releases the DocumentSemanticCoordinator verification worker on 0-item startIndexing', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pv-b5b-docsem-')))
    tempDirs.push(dir)
    const workerScript = join(dir, 'mock-docsem-worker.cjs')
    writeFileSync(
      workerScript,
      `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (msg) => {
  if (msg && msg.type === 'abort_and_exit') {
    parentPort.close();
    return;
  }
  if (msg && msg.type === 'verify_model') {
    parentPort.postMessage({
      id: msg.id,
      ok: true,
      nestedWorkerAttempts: 0,
      outboundNetworkAttempts: 0,
      verifyResult: { ok: true }
    });
    return;
  }
  parentPort.postMessage({
    id: msg.id,
    ok: false,
    errorCode: 'UNSUPPORTED',
    errorMessage: 'unexpected',
    nestedWorkerAttempts: 0,
    outboundNetworkAttempts: 0
  });
});
`,
      'utf8'
    )

    const snapshotScript = join(dir, 'mock-snapshot-worker.cjs')
    writeFileSync(
      snapshotScript,
      `const { parentPort } = require('node:worker_threads');
parentPort.postMessage({ ok: true, count: 0 });
`,
      'utf8'
    )

    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    dbs.push(db)

    const budget = new AppWorkerBudget(2)
    const fakeModelManager = {
      getStatus: () => ({
        state: 'ready' as const,
        modelId: 'Xenova/bge-small-en-v1.5',
        modelCommit: 'ea104dac',
        manifestSha256: 'a'.repeat(64),
        installDir: dir,
        totalBytes: 1,
        downloadedBytes: 1,
        errorMessage: null,
        errorCode: null,
        fileStatuses: []
      }),
      verifyInstalledIntegrity: async () => ({ installDir: dir }),
      getArtifacts: () => [],
      onStatusChange: () => () => {}
    }

    const coord = new DocumentSemanticCoordinator({
      catalog: db,
      modelManager: fakeModelManager as unknown as ConstructorParameters<
        typeof DocumentSemanticCoordinator
      >[0]['modelManager'],
      workerBudget: budget,
      workerScriptPath: workerScript,
      snapshotWorkerScriptPath: snapshotScript
    })

    try {
      const job = await coord.startIndexing({ scopeKind: 'all' })
      expect(job?.status).toBe('completed')
      expect(job?.totalItems).toBe(0)
      expect(coord.getDiagnostics().liveWorkers).toBe(0)
      expect(budget.getWorkerCount()).toBe(0)
      expect(budget.getLiveCount()).toBe(0)
    } finally {
      await coord.shutdown()
    }
  })

  it('rejects repeated truncated HEIC buffers cleanly with HeicDecodeError(CORRUPT_IMAGE)', async () => {
    const truncatedHeic = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00heicmif1', 'binary')
    for (let i = 0; i < 10; i++) {
      let err1: unknown = null
      try {
        await decodeHeicToRgba(truncatedHeic, 16_000_000)
      } catch (e) {
        err1 = e
      }
      expect(err1).toBeInstanceOf(HeicDecodeError)
      expect((err1 as HeicDecodeError).code).toBe('CORRUPT_IMAGE')

      let err2: unknown = null
      try {
        await openSharpFromImageBuffer(truncatedHeic, 16_000_000)
      } catch (e) {
        err2 = e
      }
      expect(err2).toBeInstanceOf(HeicDecodeError)
      expect((err2 as HeicDecodeError).code).toBe('CORRUPT_IMAGE')
    }
  })

  it('retries idle worker eviction for interactive requests when initially busy workers become idle', async () => {
    const budget = new AppWorkerBudget(1)
    const held = await budget.acquireSlot({ priority: 'background', label: 'busy-then-idle' })
    let evictCalls = 0

    const acquiredPromise = acquireWorkerBudgetSlot({
      budget,
      priority: 'interactive',
      label: 'thumbnail-decode',
      timeoutMs: 2_000,
      tryReleaseExternalIdleWorker: async () => {
        evictCalls += 1
        if (evictCalls === 1) {
          // Simulate initially busy worker that cannot be evicted yet.
          return false
        }
        budget.releaseReservation(held)
        return true
      }
    })

    const res = await acquiredPromise
    expect(evictCalls).toBeGreaterThanOrEqual(2)
    expect(res.priority).toBe('interactive')
    budget.releaseReservation(res)
    expect(budget.getLiveCount()).toBe(0)
  })

  it('continues retrying idle worker eviction past 2 attempts when competing waiters claim earlier freed slots', async () => {
    const budget = new AppWorkerBudget(1)
    let currentHolder = await budget.acquireSlot({ priority: 'background', label: 'slot-1' })
    let evictSuccesses = 0

    const acquiredPromise = acquireWorkerBudgetSlot({
      budget,
      priority: 'interactive',
      label: 'thumbnail-after-3-evicts',
      timeoutMs: 3_000,
      tryReleaseExternalIdleWorker: async () => {
        if (evictSuccesses < 2) {
          // Free the current slot, then simulate a competing interactive waiter immediately claiming it.
          budget.releaseReservation(currentHolder)
          currentHolder = await budget.acquireSlot({
            priority: 'interactive',
            label: `competitor-${evictSuccesses + 1}`
          })
          evictSuccesses += 1
          return true
        }
        // On the 3rd eviction attempt, release without stealing the slot back.
        budget.releaseReservation(currentHolder)
        evictSuccesses += 1
        return true
      }
    })

    const res = await acquiredPromise
    expect(evictSuccesses).toBe(3)
    expect(res.label).toBe('thumbnail-after-3-evicts')
    budget.releaseReservation(res)
    expect(budget.getLiveCount()).toBe(0)
  })
})
