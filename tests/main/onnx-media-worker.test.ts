import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { OnnxMediaWorkerClient } from '../../src/main/services/onnx/media-inference-client'
import { resolveVerifiedClipModelDir } from '../helpers/verified-model-paths'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('OnnxMediaWorkerClient lifecycle & isolation', () => {
  const clients: OnnxMediaWorkerClient[] = []

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.shutdown().catch(() => undefined)
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('spawns lazily, cancels via AbortSignal without leaking pending calls, releases on idle, and shuts down cleanly', async () => {
    const dir = makeTempDir('pv-onnx-mock-')
    const fakeWorker = join(dir, 'fake-worker.cjs')
    writeFileSync(
      fakeWorker,
      `
const { parentPort } = require('node:worker_threads');
let calls = 0;
parentPort.on('message', (req) => {
  if (req.type === 'release') {
    parentPort.postMessage({ id: req.id, ok: true, result: null });
    return;
  }
  calls += 1;
  if (req.queryText === 'slow') {
    setTimeout(() => {
      parentPort.postMessage({ id: req.id, ok: true, result: new Float32Array([calls, 0, 0]) });
    }, 300);
    return;
  }
  if (req.queryText === 'crash') {
    process.exit(1);
    return;
  }
  parentPort.postMessage({ id: req.id, ok: true, result: new Float32Array([calls, 1, 2]) });
});
`,
      'utf8'
    )

    const client = new OnnxMediaWorkerClient({
      workerScriptPath: fakeWorker,
      idleReleaseMs: 120
    })
    clients.push(client)

    // 1. Lazy spawn
    expect(client.isWorkerActive()).toBe(false)

    // 2. Concurrent requests share single worker instance (calls === 1, 2)
    const [a, b] = await Promise.all([
      client.embedClipText('m', 'hello'),
      client.embedClipText('m', 'world')
    ])
    expect(client.isWorkerActive()).toBe(true)
    expect(a).toBeInstanceOf(Float32Array)
    expect(b).toBeInstanceOf(Float32Array)
    expect(new Set([a?.[0], b?.[0]]).size).toBe(2)

    // 3. Pre-aborted signal rejects immediately
    const preAc = new AbortController()
    preAc.abort()
    await expect(client.embedClipText('m', 'fast', preAc.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(client.getPendingCount()).toBe(0)

    // 4. In-flight abort rejects promptly and does not break subsequent calls
    const ac = new AbortController()
    const slowP = client.embedClipText('m', 'slow', ac.signal)
    setTimeout(() => ac.abort(), 30)
    await expect(slowP).rejects.toMatchObject({ name: 'AbortError' })
    expect(client.getPendingCount()).toBe(0)

    // 5. Crash recovery: exiting worker rejects pending call and respawns cleanly
    await expect(client.embedClipText('m', 'crash')).rejects.toThrow(/exited unexpectedly/i)
    const recovered = await client.embedClipText('m', 'after-crash')
    expect(recovered?.[0]).toBe(1) // fresh worker restarted calls counter at 1

    // 6. Idle auto-release tears down worker and respawns transparently on next call
    await new Promise((r) => setTimeout(r, 250))
    expect(client.isWorkerActive()).toBe(false)
    const respawned = await client.embedClipText('m', 'after-idle')
    expect(respawned?.[0]).toBe(1)

    // 7. Shutdown prevents future calls
    await client.shutdown()
    expect(client.isWorkerActive()).toBe(false)
    await expect(client.embedClipText('m', 'after-shutdown')).rejects.toThrow(/shut down/i)
  })

  it('does not reject a newly respawned worker request when a retiring worker exits during release()', async () => {
    const dir = makeTempDir('pv-onnx-respawn-')
    const fakeWorker = join(dir, 'slow-release-worker.cjs')
    writeFileSync(
      fakeWorker,
      `
const { parentPort, threadId } = require('node:worker_threads');
parentPort.on('message', (req) => {
  if (req.type === 'release') {
    setTimeout(() => {
      parentPort.postMessage({ id: req.id, ok: true, result: null });
    }, 150);
    return;
  }
  if (req.queryText === 'delayed-on-new') {
    setTimeout(() => {
      parentPort.postMessage({ id: req.id, ok: true, result: new Float32Array([threadId, 42, 0]) });
    }, 220);
    return;
  }
  parentPort.postMessage({ id: req.id, ok: true, result: new Float32Array([threadId, 1, 0]) });
});
`,
      'utf8'
    )

    const client = new OnnxMediaWorkerClient({
      workerScriptPath: fakeWorker,
      idleReleaseMs: 0,
      releaseTimeoutMs: 500
    })
    clients.push(client)

    const first = await client.embedClipText('m', 'init')
    const releaseP = client.release()
    // Immediately send a new request while the old worker is still finishing its release ack.
    const nextP = client.embedClipText('m', 'delayed-on-new')
    expect(client.getPendingCount()).toBe(1)

    const [, second] = await Promise.all([releaseP, nextP])
    expect(second).toBeInstanceOf(Float32Array)
    expect(second?.[1]).toBe(42)
    expect(second?.[0]).not.toBe(first?.[0])
    expect(client.getPendingCount()).toBe(0)
  })

  const hasClipModel = existsSync(
    join(resolveVerifiedClipModelDir(), 'onnx', 'vision_model_quantized.onnx')
  )

  it.skipIf(!hasClipModel)(
    'runs real CLIP image + text embeddings inside the isolated ONNX worker thread and releases cleanly',
    async () => {
      const clipModelDir = resolveVerifiedClipModelDir()
      const client = new OnnxMediaWorkerClient({ idleReleaseMs: 0 })
      clients.push(client)

      const imgBytes = await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: 220, g: 80, b: 40 } }
      })
        .jpeg({ quality: 90 })
        .toBuffer()

      const [imgVec, textVec] = await Promise.all([
        client.embedClipImage(clipModelDir, imgBytes, 512),
        client.embedClipText(clipModelDir, 'orange sunset')
      ])

      expect(imgVec).toBeInstanceOf(Float32Array)
      expect(imgVec?.length).toBe(512)
      expect(textVec).toBeInstanceOf(Float32Array)
      expect(textVec?.length).toBe(512)

      await client.release()
      expect(client.isWorkerActive()).toBe(false)
    }
  )
})
