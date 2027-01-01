// @vitest-environment node
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog'
import { DocumentClassificationWorkerRunner } from '../../src/main/services/documents/classification/worker-runner'
import {
  DocSearchCancelledError,
  DocSearchOverloadError,
  DocSemanticModelManager,
  DocumentSearchCoordinator,
  type DocSemanticModelArtifactSpec
} from '../../src/main/services/documents/semantic'
import {
  SearchCancelledError,
  SearchOverloadError,
  SemanticSearchCoordinator
} from '../../src/main/services/semantic/search-coordinator'
import { PeopleRecognitionCoordinator } from '../../src/main/services/people/coordinator'
import { AppWorkerBudget, acquireWorkerBudgetSlot } from '../../src/main/services/worker-budget'

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function createSyntheticDocModel(dir: string): DocSemanticModelArtifactSpec[] {
  const files: Array<{ relativePath: string; content: Buffer }> = [
    { relativePath: 'config.json', content: Buffer.from('{"hidden_size":384}\n', 'utf8') },
    { relativePath: 'tokenizer.json', content: Buffer.from('{"version":"1.0"}\n', 'utf8') },
    { relativePath: 'tokenizer_config.json', content: Buffer.from('{"model_max_length":512}\n') },
    { relativePath: 'special_tokens_map.json', content: Buffer.from('{"cls_token":"[CLS]"}\n') },
    { relativePath: 'onnx/model_quantized.onnx', content: Buffer.from('SYNTH_ONNX_MODEL', 'utf8') }
  ]
  return files.map((f) => {
    const abs = join(dir, f.relativePath)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, f.content)
    return {
      relativePath: f.relativePath,
      byteSize: f.content.byteLength,
      sha256: sha256Hex(f.content)
    }
  })
}

function createFakeWorker(): EventEmitter & Worker {
  return new EventEmitter() as EventEmitter & Worker
}

describe('Batch 5 Section 3A — AppWorkerBudget priority integration', () => {
  const tempDirs: string[] = []

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-wb-priority-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('grants interactive slots ahead of queued background waiters under contention', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 3,
      maxQueued: 16,
      maxInteractiveConsecutive: 4
    })

    const bg1 = await budget.acquireSlot({ priority: 'background', label: 'bg1' })
    const bg2 = await budget.acquireSlot({ priority: 'background', label: 'bg2' })
    const bg3 = await budget.acquireSlot({ priority: 'background', label: 'bg3' })

    const order: string[] = []
    const bgWaiter = budget
      .acquireSlot({ priority: 'background', label: 'bg-queued' })
      .then((res) => {
        order.push(res.label ?? 'bg')
        return res
      })
    const intWaiter = budget
      .acquireSlot({ priority: 'interactive', label: 'int-search' })
      .then((res) => {
        order.push(res.label ?? 'int')
        return res
      })

    budget.releaseSlot(bg1)
    const intRes = await intWaiter
    expect(order).toEqual(['int-search'])

    budget.releaseSlot(bg2)
    const bgRes = await bgWaiter
    expect(order).toEqual(['int-search', 'bg-queued'])

    budget.releaseSlot(intRes)
    budget.releaseSlot(bg3)
    budget.releaseSlot(bgRes)
    expect(budget.getMetrics().peakLiveWorkers).toBeLessThanOrEqual(3)
    expect(budget.getMetrics().reserved).toBe(0)
    expect(budget.getMetrics().liveWorkers).toBe(0)
  })

  it('prevents background starvation after maxInteractiveConsecutive interactive grants', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 1,
      maxQueued: 16,
      maxInteractiveConsecutive: 3
    })

    const order: string[] = []
    const initial = await budget.acquireSlot({ priority: 'interactive', label: 'i1' })
    order.push('i1')

    const bgPromise = budget
      .acquireSlot({ priority: 'background', label: 'bg-fair' })
      .then((res) => {
        order.push('bg-fair')
        return res
      })

    const interactivePromises: Promise<void>[] = []
    for (let i = 2; i <= 4; i++) {
      const label = `i${i}`
      interactivePromises.push(
        budget.acquireSlot({ priority: 'interactive', label }).then((res) => {
          order.push(label)
          budget.releaseSlot(res)
        })
      )
    }

    budget.releaseSlot(initial)
    const bgRes = await bgPromise
    budget.releaseSlot(bgRes)
    await Promise.all(interactivePromises)

    expect(order).toEqual(['i1', 'i2', 'i3', 'bg-fair', 'i4'])
  })

  it('rejects immediately on AbortSignal cancellation and leaves zero leaked reservations', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 8 })
    const holder = await budget.acquireSlot({ priority: 'background', label: 'holder' })

    const ac = new AbortController()
    const waiting = budget.acquireSlot({
      priority: 'interactive',
      label: 'aborted-search',
      signal: ac.signal
    })
    const nextBg = budget.acquireSlot({ priority: 'background', label: 'next-bg' })

    expect(budget.getMetrics().waitingInteractive).toBe(1)
    expect(budget.getMetrics().waitingBackground).toBe(1)

    ac.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(budget.getMetrics().waitingInteractive).toBe(0)
    expect(budget.getMetrics().reserved).toBe(1)

    budget.releaseSlot(holder)
    const bgRes = await nextBg
    expect(bgRes.label).toBe('next-bg')
    budget.releaseSlot(bgRes)
    expect(budget.getMetrics().reserved).toBe(0)
    expect(budget.getMetrics().liveWorkers).toBe(0)
  })

  it('drain() cleanly rejects all pending waiters on shutdown without deadlocks or leaks', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 8 })
    const holder = await budget.acquireSlot({ priority: 'background', label: 'holder' })

    const intWaiter = budget.acquireSlot({ priority: 'interactive', label: 'w-int' })
    const bgWaiter = budget.acquireSlot({ priority: 'background', label: 'w-bg' })

    const drainedCount = budget.drain('App shutting down')
    expect(drainedCount).toBe(2)

    await expect(intWaiter).rejects.toThrow(/App shutting down/)
    await expect(bgWaiter).rejects.toThrow(/App shutting down/)

    expect(budget.getMetrics().waitingInteractive).toBe(0)
    expect(budget.getMetrics().waitingBackground).toBe(0)
    expect(budget.getMetrics().reserved).toBe(1)

    budget.releaseSlot(holder)
    expect(budget.getMetrics().reserved).toBe(0)
    expect(budget.getMetrics().liveWorkers).toBe(0)
  })

  it('releases reservation cleanly on failed worker spawn and wakes the next waiter', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 8 })
    const r1 = await budget.acquireSlot({ priority: 'interactive', label: 'will-fail' })

    const waiter = budget.acquireSlot({ priority: 'background', label: 'after-fail' })
    expect(budget.getMetrics().waitingBackground).toBe(1)

    // Simulate spawn failure before promote()
    const promoted = false
    try {
      throw new Error('simulated spawn failure')
    } catch {
      // expected
    } finally {
      if (!promoted) {
        budget.releaseReservation(r1)
      }
    }

    const r2 = await waiter
    expect(r2.label).toBe('after-fail')
    budget.releaseReservation(r2)
    expect(budget.getMetrics().reserved).toBe(0)
    expect(budget.getMetrics().liveWorkers).toBe(0)
  })

  it('never exceeds maxLiveWorkers across concurrent interactive and background workers', async () => {
    const maxLiveWorkers = 3
    const budget = new AppWorkerBudget({ maxLiveWorkers, maxQueued: 32 })
    let activeNow = 0
    let observedMax = 0
    const workers: Array<EventEmitter & Worker> = []

    const tasks = Array.from({ length: 12 }, (_, idx) => {
      const priority = idx % 3 === 0 ? 'interactive' : 'background'
      return (async () => {
        const res = await budget.acquireSlot({ priority, label: `${priority}-${idx}` })
        const fake = createFakeWorker()
        budget.promote(res, fake)
        workers.push(fake)
        activeNow++
        observedMax = Math.max(observedMax, activeNow)
        expect(budget.getLiveCount()).toBeLessThanOrEqual(maxLiveWorkers)
        await new Promise((r) => setTimeout(r, 10))
        activeNow--
        fake.emit('exit', 0)
      })()
    })

    await Promise.all(tasks)
    expect(observedMax).toBeLessThanOrEqual(maxLiveWorkers)
    expect(budget.getMetrics().peakLiveWorkers).toBeLessThanOrEqual(maxLiveWorkers)
    expect(budget.getMetrics().liveWorkers).toBe(0)
    expect(budget.getMetrics().reserved).toBe(0)
  })

  it('prioritizes DocumentSearchCoordinator (interactive) over DocClassifyWorkerRunner (background) on a shared budget', async () => {
    const root = makeTempDir()
    const modelsRootDir = join(root, 'models')
    const modelDir = join(modelsRootDir, 'bge-small')
    mkdirSync(modelDir, { recursive: true })
    const artifacts = createSyntheticDocModel(modelDir)

    const catalogPath = join(root, 'catalog.sqlite')
    const catalog = CatalogDatabase.open({ catalogPath })
    let searchCoord: DocumentSearchCoordinator | null = null
    let classifyRunner: DocumentClassificationWorkerRunner | null = null
    try {
      const modelManager = new DocSemanticModelManager({
        modelsRootDir,
        artifacts,
        getApprovedRoots: () => [root],
        getVaultRoot: () => null
      })
      // Point manager at our synthetic model dir
      const origGetStatus = modelManager.getStatus.bind(modelManager)
      modelManager.getStatus = () => ({
        ...origGetStatus(),
        state: 'ready',
        installDir: modelDir
      })
      modelManager.verifyInstalledIntegrity = async () => ({
        installDir: modelDir,
        modelId: origGetStatus().modelId,
        modelCommit: origGetStatus().modelCommit,
        manifestSha256: origGetStatus().manifestSha256
      })

      const docSearchWorkerPath = join(root, 'doc-search-stub.cjs')
      writeFileSync(
        docSearchWorkerPath,
        `const { parentPort } = require('node:worker_threads');
         parentPort.on('message', (msg) => {
           if (msg.type === 'search') {
             parentPort.postMessage({
               id: msg.id,
               ok: true,
               items: [],
               totalMatched: 0,
               hasMore: false,
               eligibleChunkCount: 0,
               corruptChunkCount: 0,
               queryTokenCount: 1,
               queryTruncated: false,
               queryLatencyMs: 1,
               nestedWorkerAttempts: 0,
               outboundNetworkAttempts: 0
             });
           } else if (msg.type === 'shutdown' || msg.type === 'abort_and_exit') {
             parentPort.close();
           }
         });`,
        'utf8'
      )

      const classifyWorkerPath = join(root, 'classify-stub.cjs')
      writeFileSync(
        classifyWorkerPath,
        `const { parentPort } = require('node:worker_threads');
         parentPort.on('message', (msg) => {
           if (msg.type === 'classify_batch') {
             parentPort.postMessage({
               id: msg.id,
               ok: true,
               results: msg.inputs.map((inp) => ({
                 fileLocationId: inp.fileLocationId,
                 purpose: 'other',
                 origin: 'unknown',
                 clutterClass: 'keep',
                 confidence: 0.5,
                 matchedRules: []
               })),
               nestedWorkerAttempts: 0,
               outboundNetworkAttempts: 0
             });
           }
         });`,
        'utf8'
      )

      const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 16 })
      const holder = await budget.acquireSlot({ priority: 'background', label: 'blocker' })

      searchCoord = new DocumentSearchCoordinator({
        catalog,
        modelManager,
        workerBudget: budget,
        workerScriptPath: docSearchWorkerPath,
        admissionTimeoutMs: 5_000
      })
      classifyRunner = new DocumentClassificationWorkerRunner({
        workerBudget: budget,
        workerScriptPath: classifyWorkerPath,
        admissionWaitTimeoutMs: 5_000
      })

      const grantOrder: string[] = []
      const origAcquireSlot = budget.acquireSlot.bind(budget)
      budget.acquireSlot = (opts) => {
        return origAcquireSlot(opts).then((res) => {
          grantOrder.push(`${opts?.priority ?? 'interactive'}:${opts?.label ?? 'unlabeled'}`)
          return res
        })
      }

      const bgPromise = classifyRunner.classifyBatch([
        {
          fileLocationId: 1,
          fileName: 'notes.txt',
          extension: '.txt',
          relativePath: 'notes.txt',
          extractedText: 'hello world'
        } as never
      ])

      // Wait briefly so background runner is queued first
      await new Promise((r) => setTimeout(r, 40))

      const intPromise = searchCoord.search({ query: 'hello' })

      // Wait briefly so interactive search is also queued before releasing holder
      await new Promise((r) => setTimeout(r, 40))
      expect(budget.getMetrics().waitingBackground).toBe(1)
      expect(budget.getMetrics().waitingInteractive).toBe(1)

      budget.releaseSlot(holder)

      const searchRes = await intPromise
      expect(searchRes.totalMatched).toBe(0)
      // Release search worker so background classify runner can take the slot
      await searchCoord.releaseIdleWorker()

      const classifyRes = await bgPromise
      expect(classifyRes).toHaveLength(1)

      expect(grantOrder[0]).toBe('interactive:doc-semantic-search')
      expect(grantOrder[1]).toBe('background:doc-classify')

      await searchCoord.shutdown()
      await classifyRunner.shutdown()
      searchCoord = null
      classifyRunner = null

      expect(budget.getMetrics().liveWorkers).toBe(0)
      expect(budget.getMetrics().reserved).toBe(0)
      expect(budget.getMetrics().peakLiveWorkers).toBeLessThanOrEqual(1)
    } finally {
      await searchCoord?.shutdown().catch(() => {})
      await classifyRunner?.shutdown().catch(() => {})
      catalog.close()
    }
  })

  it('attaches WORKER_BUDGET_OVERLOAD on full queue and WORKER_BUDGET_CANCELLED on drain()', async () => {
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 1 })
    const holder = await budget.acquireSlot({ priority: 'background', label: 'holder' })

    const queued = budget.acquireSlot({ priority: 'interactive', label: 'queued-1' })
    await expect(
      budget.acquireSlot({ priority: 'interactive', label: 'overflow' })
    ).rejects.toMatchObject({ code: 'WORKER_BUDGET_OVERLOAD' })

    const drained = budget.drain('Shutdown now')
    expect(drained).toBe(1)
    await expect(queued).rejects.toMatchObject({
      name: 'AbortError',
      code: 'WORKER_BUDGET_CANCELLED'
    })

    budget.releaseSlot(holder)
    expect(budget.getMetrics().reserved).toBe(0)
  })

  it('avoids head-of-line blocking when front waiter is blocked solely by its own external live workers', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 1,
      maxQueued: 8,
      maxInteractiveConsecutive: 2
    })
    const holder = await budget.acquireSlot({ priority: 'background', label: 'holder' })

    let extBlocked = 1
    const order: string[] = []

    const frontBlocked = budget
      .acquireSlot({
        priority: 'interactive',
        label: 'ext-blocked',
        getExternalLiveWorkers: () => extBlocked
      })
      .then((res) => {
        order.push('ext-blocked')
        return res
      })

    const eligible = budget
      .acquireSlot({
        priority: 'interactive',
        label: 'eligible-next'
      })
      .then((res) => {
        order.push('eligible-next')
        return res
      })

    budget.releaseSlot(holder)
    const eligibleRes = await eligible
    expect(order).toEqual(['eligible-next'])

    extBlocked = 0
    budget.releaseSlot(eligibleRes)
    const frontRes = await frontBlocked
    expect(order).toEqual(['eligible-next', 'ext-blocked'])
    budget.releaseSlot(frontRes)
  })

  it('wakes a queued background waiter when anti-starvation skips interactive fast path', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 1,
      maxQueued: 8,
      maxInteractiveConsecutive: 1
    })

    // Queue a background waiter while external=1, take 1 interactive grant so
    // consecutiveInteractive === maxInteractiveConsecutive (1), then release interactive
    // while ext=1 so bgFair stays queued, then clear ext.
    let ext = 1
    const bgFair = budget.acquireSlot({
      priority: 'background',
      label: 'bg-fair',
      getExternalLiveWorkers: () => ext
    })
    const i2 = await budget.acquireSlot({ priority: 'interactive', label: 'i2' })
    budget.releaseSlot(i2)
    ext = 0

    // Now slot is free, consecutiveInteractive === 1, and bgFair is waiting.
    // A new interactive request skips the fast path and must call drainWaiters() so bgFair wakes immediately.
    const i3 = budget.acquireSlot({ priority: 'interactive', label: 'i3' })
    const bgFairRes = await bgFair
    expect(bgFairRes.label).toBe('bg-fair')
    budget.releaseSlot(bgFairRes)
    const i3Res = await i3
    expect(i3Res.label).toBe('i3')
    budget.releaseSlot(i3Res)
  })

  it('includes external live workers in recordPeak() on promote() and uncounts immediately-aborted interactive grants', async () => {
    const budget = new AppWorkerBudget({
      maxLiveWorkers: 2,
      maxQueued: 8,
      maxInteractiveConsecutive: 1
    })

    const res = await budget.acquireSlot({
      priority: 'interactive',
      label: 'with-ext',
      getExternalLiveWorkers: () => 1
    })
    const fake = createFakeWorker()
    budget.promote(res, fake)
    expect(budget.getMetrics().peakLiveWorkers).toBe(2)
    fake.emit('exit', 0)

    // Now simulate an immediately-aborted interactive grant via acquireWorkerBudgetSlot
    let cancelNow = false
    const ac = new AbortController()
    const origAcquire = budget.acquireSlot.bind(budget)
    budget.acquireSlot = async (opts) => {
      const r = await origAcquire(opts)
      cancelNow = true
      return r
    }
    await expect(
      acquireWorkerBudgetSlot({
        budget,
        priority: 'interactive',
        label: 'aborted-after-grant',
        signal: ac.signal,
        shouldCancel: () => cancelNow
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    budget.acquireSlot = origAcquire

    // Because the immediately-aborted interactive grant was uncounted, a background waiter is not
    // forced solely by that aborted grant; verify no leaked reservation.
    expect(budget.getMetrics().reserved).toBe(0)
    expect(budget.getMetrics().liveWorkers).toBe(0)
  })

  it('maps WORKER_BUDGET_OVERLOAD and WORKER_BUDGET_CANCELLED in search coordinators', async () => {
    const root = makeTempDir()
    const modelsRootDir = join(root, 'models')
    const modelDir = join(modelsRootDir, 'bge-small')
    mkdirSync(modelDir, { recursive: true })
    const artifacts = createSyntheticDocModel(modelDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.sqlite') })

    try {
      // DocumentSearchCoordinator mapping
      const docModelManager = new DocSemanticModelManager({
        modelsRootDir,
        artifacts,
        getApprovedRoots: () => [root],
        getVaultRoot: () => null
      })
      const origGetStatus = docModelManager.getStatus.bind(docModelManager)
      docModelManager.getStatus = () => ({
        ...origGetStatus(),
        state: 'ready',
        installDir: modelDir
      })
      docModelManager.verifyInstalledIntegrity = async () => ({
        installDir: modelDir,
        modelId: origGetStatus().modelId,
        modelCommit: origGetStatus().modelCommit,
        manifestSha256: origGetStatus().manifestSha256
      })

      const docBudget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 0 })
      const docHolder = await docBudget.acquireSlot({ priority: 'background', label: 'blocker' })
      const docCoord = new DocumentSearchCoordinator({
        catalog,
        modelManager: docModelManager,
        workerBudget: docBudget,
        admissionTimeoutMs: 5_000
      })
      await expect(docCoord.search({ query: 'overload' })).rejects.toBeInstanceOf(
        DocSearchOverloadError
      )
      docBudget.releaseSlot(docHolder)
      await docCoord.shutdown()

      const docDrainBudget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 4 })
      const docDrainHolder = await docDrainBudget.acquireSlot({
        priority: 'background',
        label: 'blocker'
      })
      const docDrainCoord = new DocumentSearchCoordinator({
        catalog,
        modelManager: docModelManager,
        workerBudget: docDrainBudget,
        admissionTimeoutMs: 5_000
      })
      const docPending = docDrainCoord.search({ query: 'cancelled' })
      await new Promise((r) => setTimeout(r, 30))
      docDrainBudget.drain('App shutdown')
      await expect(docPending).rejects.toBeInstanceOf(DocSearchCancelledError)
      docDrainBudget.releaseSlot(docDrainHolder)
      await docDrainCoord.shutdown()

      // SemanticSearchCoordinator mapping
      const fakePhotoModelManager = {
        getStatus: () => ({ state: 'ready' }),
        getActiveModelInstallDir: () => modelDir
      } as never

      const photoBudget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 0 })
      const photoHolder = await photoBudget.acquireSlot({
        priority: 'background',
        label: 'blocker'
      })
      const photoCoord = new SemanticSearchCoordinator({
        catalog,
        modelManager: fakePhotoModelManager,
        workerBudget: photoBudget,
        requestTimeoutMs: 5_000
      })
      await expect(photoCoord.search({ queryText: 'overload' })).rejects.toBeInstanceOf(
        SearchOverloadError
      )
      photoBudget.releaseSlot(photoHolder)
      await photoCoord.shutdown()

      const photoDrainBudget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 4 })
      const photoDrainHolder = await photoDrainBudget.acquireSlot({
        priority: 'background',
        label: 'blocker'
      })
      const photoDrainCoord = new SemanticSearchCoordinator({
        catalog,
        modelManager: fakePhotoModelManager,
        workerBudget: photoDrainBudget,
        requestTimeoutMs: 5_000
      })
      const photoPending = photoDrainCoord.search({ queryText: 'cancelled' })
      await new Promise((r) => setTimeout(r, 30))
      photoDrainBudget.drain('App shutdown')
      await expect(photoPending).rejects.toBeInstanceOf(SearchCancelledError)
      photoDrainBudget.releaseSlot(photoDrainHolder)
      await photoDrainCoord.shutdown()
    } finally {
      catalog.close()
    }
  })

  it('guards PeopleRecognitionCoordinator ensureWorker single-flight and post-reservation pause/cancel', async () => {
    const root = makeTempDir()
    const workerPath = join(root, 'people-stub.cjs')
    writeFileSync(workerPath, 'setInterval(() => {}, 1000);', 'utf8')
    const catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.sqlite') })
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 4 })

    const fakePeopleModel = {
      getStatus: () => ({
        humanReady: true,
        petReady: false
      }),
      getResolvedArtifactPaths: () => ({
        yunetPath: null,
        sfacePath: null,
        rtdetrPath: null,
        dinov2Path: null
      }),
      getExecutionProviderPreference: () => 'cpu' as const,
      hasOptedIn: () => true,
      markOptedIn: () => {},
      onStatus: () => () => {}
    }

    const coord = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: fakePeopleModel as never,
      workerBudget: budget,
      workerPath
    })

    try {
      // Simulate pause occurring immediately as reserveWorkerBudget resolves
      let reserveCalls = 0
      const slot = await budget.acquireSlot({ priority: 'background', label: 'hold' })
      const origReserve = (
        coord as unknown as { reserveWorkerBudget: () => Promise<typeof slot> }
      ).reserveWorkerBudget.bind(coord)
      ;(
        coord as unknown as { reserveWorkerBudget: () => Promise<typeof slot> }
      ).reserveWorkerBudget = async () => {
        reserveCalls += 1
        const r = await origReserve()
        ;(coord as unknown as { pauseRequested: boolean }).pauseRequested = true
        return r
      }

      const ensureWorker = (
        coord as unknown as { ensureWorker: () => Promise<Worker> }
      ).ensureWorker.bind(coord)

      const p1 = ensureWorker()
      const p2 = ensureWorker()
      const r1 = p1.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      )
      const r2 = p2.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      )

      budget.releaseSlot(slot)
      const [res1, res2] = await Promise.all([r1, r2])
      expect(reserveCalls).toBe(1)
      expect(res1.ok).toBe(false)
      expect(res2.ok).toBe(false)
      if (!res1.ok) {
        expect(String(res1.err)).toMatch(/paused or cancelled/i)
      }
      if (!res2.ok) {
        expect(String(res2.err)).toMatch(/paused or cancelled/i)
      }
      expect(budget.getMetrics().reserved).toBe(0)
      expect(budget.getMetrics().liveWorkers).toBe(0)
    } finally {
      await coord.shutdown()
      catalog.close()
    }
  })

  it('awaits in-flight spawningWorkerPromise during DocumentClassificationWorkerRunner.shutdown()', async () => {
    const root = makeTempDir()
    const workerPath = join(root, 'classify-stub.cjs')
    writeFileSync(
      workerPath,
      `const { parentPort } = require('node:worker_threads');
       parentPort.on('message', () => {});`,
      'utf8'
    )
    const budget = new AppWorkerBudget({ maxLiveWorkers: 1, maxQueued: 4 })
    const runner = new DocumentClassificationWorkerRunner({
      workerBudget: budget,
      workerScriptPath: workerPath,
      admissionWaitTimeoutMs: 5_000
    })

    let resolveDeferredSpawn!: () => void
    let spawnFinished = false
    const deferredSpawn = new Promise<Worker>((_, reject) => {
      resolveDeferredSpawn = () => {
        spawnFinished = true
        reject(new Error('late spawn failure'))
      }
    })
    ;(
      runner as unknown as { spawningWorkerPromise: Promise<Worker> | null }
    ).spawningWorkerPromise = deferredSpawn

    const shutdownPromise = runner.shutdown()
    await new Promise((r) => setTimeout(r, 20))
    expect(spawnFinished).toBe(false)

    resolveDeferredSpawn()
    await shutdownPromise
    expect(spawnFinished).toBe(true)
    expect(budget.getMetrics().liveWorkers).toBe(0)
    expect(budget.getMetrics().reserved).toBe(0)
  })
})
