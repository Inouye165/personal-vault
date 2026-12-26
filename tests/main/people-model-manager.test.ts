// @vitest-environment node
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PEOPLE_APPROVED_DOWNLOAD_HOSTS,
  PEOPLE_MODEL_ARTIFACTS,
  type PeopleModelArtifactSpec
} from '../../src/main/services/people/manifest'
import { PeopleModelManager } from '../../src/main/services/people/model-manager'
import { TestModeRestrictionError } from '../../src/main/test-mode'

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeTestArtifacts(): {
  readonly specs: readonly PeopleModelArtifactSpec[]
  readonly blobs: ReadonlyMap<string, Buffer>
} {
  const blobs = new Map<string, Buffer>()
  const specs: PeopleModelArtifactSpec[] = PEOPLE_MODEL_ARTIFACTS.map((spec, idx) => {
    const content = Buffer.from(`fake-onnx-model-${spec.key}-${idx}-` + 'x'.repeat(64), 'utf8')
    blobs.set(spec.relativePath, content)
    return {
      ...spec,
      byteSize: content.length,
      sha256: sha256Hex(content)
    }
  })
  return { specs, blobs }
}

describe('PeopleModelManager (Stage 3)', () => {
  const tempDirs: string[] = []
  const servers: Server[] = []

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('starts unprovisioned, downloads checksum-verified artifacts from approved host, and persists across restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-people-mm-'))
    tempDirs.push(root)
    const { specs, blobs } = makeTestArtifacts()

    const server = createServer((req, res) => {
      const urlPath = (req.url ?? '').replace(/^\//, '')
      const match = specs.find((s) => urlPath.endsWith(s.downloadUrlPath))
      if (!match) {
        res.statusCode = 404
        res.end('Not found')
        return
      }
      const data = blobs.get(match.relativePath)!
      res.setHeader('Content-Length', String(data.length))
      res.end(data)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const manager = new PeopleModelManager({
      modelsRootDir: join(root, 'models'),
      settingsPath: join(root, 'people-settings.json'),
      artifacts: specs,
      baseDownloadUrl: baseUrl,
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowLoopbackHttpForTests: true
    })

    await manager.initialize()
    expect(manager.getStatus().state).toBe('unprovisioned')
    expect(manager.getStatus().humanReady).toBe(false)
    expect(manager.getStatus().petReady).toBe(false)

    const readyStatus = await manager.downloadAllModels()
    expect(readyStatus.state).toBe('ready')
    expect(readyStatus.humanReady).toBe(true)
    expect(readyStatus.petReady).toBe(true)
    expect(readyStatus.downloadedBytes).toBe(readyStatus.totalBytes)

    // Restarted manager auto-detects verified models and preserves execution provider preference
    manager.setExecutionProvider('cpu')
    const manager2 = new PeopleModelManager({
      modelsRootDir: join(root, 'models'),
      settingsPath: join(root, 'people-settings.json'),
      artifacts: specs
    })
    await manager2.initialize()
    expect(manager2.getStatus().state).toBe('ready')
    expect(manager2.getStatus().executionProvider).toBe('cpu')
  })

  it('rejects checksum mismatches during download and supports offline folder import (including HF cache layout)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-people-mm-bad-'))
    tempDirs.push(root)
    const { specs, blobs } = makeTestArtifacts()

    const badServer = createServer((_req, res) => {
      res.end(Buffer.from('corrupt-bytes', 'utf8'))
    })
    servers.push(badServer)
    await new Promise<void>((resolve) => badServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = badServer.address() as { port: number }

    const manager = new PeopleModelManager({
      modelsRootDir: join(root, 'models'),
      settingsPath: join(root, 'people-settings.json'),
      artifacts: specs,
      baseDownloadUrl: `http://127.0.0.1:${addr.port}`,
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowLoopbackHttpForTests: true
    })
    await manager.initialize()
    const failedStatus = await manager.downloadAllModels()
    expect(failedStatus.state).toBe('error')
    expect(failedStatus.error).toMatch(/size|sha-256|checksum|mismatch/i)

    // Stage an offline folder matching HuggingFace cache layout
    const importDir = join(root, 'offline-hf-cache')
    for (const s of specs) {
      const target = join(importDir, s.hfCacheSubpath)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, blobs.get(s.relativePath)!)
    }

    const imported = await manager.importFromFolder(importDir)
    expect(imported.state).toBe('ready')
    expect(imported.humanReady).toBe(true)
    expect(imported.petReady).toBe(true)
  })

  it('keeps state unprovisioned with empty autoDetectDirs and fails closed on TestModeRestrictionError', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-people-mm-restrict-'))
    tempDirs.push(root)
    const { specs } = makeTestArtifacts()

    const manager = new PeopleModelManager({
      modelsRootDir: join(root, 'models'),
      settingsPath: join(root, 'people-settings.json'),
      artifacts: specs,
      autoDetectDirs: []
    })
    await manager.initialize()
    expect(manager.getStatus().state).toBe('unprovisioned')
    expect(manager.getStatus().error).toBeNull()

    const restrictedManager = new PeopleModelManager({
      modelsRootDir: join(root, 'models-blocked'),
      settingsPath: join(root, 'blocked-settings.json'),
      artifacts: specs,
      assertPathAllowed: () => {
        throw new TestModeRestrictionError('Blocked outside test root')
      }
    })
    await expect(restrictedManager.initialize()).rejects.toThrow(TestModeRestrictionError)
  })

  it('pins the verified HuggingFace DINOv2 commit and allows official HuggingFace CDN redirect hosts', () => {
    const dino = PEOPLE_MODEL_ARTIFACTS.find((a) => a.key === 'dinov2_small')
    expect(dino).toBeDefined()
    expect(dino!.modelCommit).toBe('08c606e3123472a388efa59181b677d428f69bbd')
    expect(dino!.downloadUrlPath).toBe(
      'onnx-community/dinov2-small-ONNX/resolve/08c606e3123472a388efa59181b677d428f69bbd/onnx/model.onnx'
    )
    expect(PEOPLE_APPROVED_DOWNLOAD_HOSTS).toContain('huggingface.co')
    expect(PEOPLE_APPROVED_DOWNLOAD_HOSTS).toContain('us.aws.cdn.hf.co')
    expect(PEOPLE_APPROVED_DOWNLOAD_HOSTS).toContain('cdn-lfs.hf.co')
    expect(PEOPLE_APPROVED_DOWNLOAD_HOSTS).toContain('cdn-lfs-us-1.hf.co')
    expect(PEOPLE_APPROVED_DOWNLOAD_HOSTS).toContain('cdn-lfs-eu-1.hf.co')
  })

  it('handles HTTP download failures, cleans staging dirs, supports mid-download cancellation and retry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-people-mm-retry-'))
    tempDirs.push(root)
    const { specs, blobs } = makeTestArtifacts()

    let mode: 'fail404' | 'fail500' | 'slow' | 'ok' = 'fail404'
    let startedSlowResolve: (() => void) | null = null
    const startedSlow = new Promise<void>((res) => {
      startedSlowResolve = res
    })

    const server = createServer((req, res) => {
      const urlPath = (req.url ?? '').replace(/^\//, '')
      const match = specs.find((s) => urlPath.endsWith(s.downloadUrlPath))
      if (mode === 'fail404' || !match) {
        res.statusCode = 404
        res.end('Not Found')
        return
      }
      if (mode === 'fail500') {
        res.statusCode = 500
        res.end('Server Error')
        return
      }
      const data = blobs.get(match.relativePath)!
      if (mode === 'slow') {
        res.writeHead(200, { 'Content-Length': String(data.length) })
        res.write(data.subarray(0, 8))
        startedSlowResolve?.()
        // Keep response open until client aborts
        req.on('close', () => {
          try {
            res.end()
          } catch {
            // ignore
          }
        })
        return
      }
      res.setHeader('Content-Length', String(data.length))
      res.end(data)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const modelsRootDir = join(root, 'models')

    const manager = new PeopleModelManager({
      modelsRootDir,
      settingsPath: join(root, 'people-settings.json'),
      artifacts: specs,
      baseDownloadUrl: `http://127.0.0.1:${addr.port}`,
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowLoopbackHttpForTests: true
    })

    await manager.initialize()
    const fail404 = await manager.downloadAllModels()
    expect(fail404.state).toBe('error')
    expect(fail404.error).toMatch(/404/)
    expect(readdirSync(modelsRootDir).filter((e) => e.startsWith('.staging-'))).toEqual([])

    mode = 'fail500'
    const fail500 = await manager.downloadAllModels()
    expect(fail500.state).toBe('error')
    expect(fail500.error).toMatch(/500/)
    expect(readdirSync(modelsRootDir).filter((e) => e.startsWith('.staging-'))).toEqual([])

    mode = 'slow'
    const dlPromise = manager.downloadAllModels()
    await startedSlow
    manager.cancelDownload()
    const cancelled = await dlPromise
    expect(cancelled.state).toBe('unprovisioned')
    expect(cancelled.error).toBeNull()
    expect(readdirSync(modelsRootDir).filter((e) => e.startsWith('.staging-'))).toEqual([])

    // Retry succeeds cleanly after failure + cancel
    mode = 'ok'
    const recovered = await manager.downloadAllModels()
    expect(recovered.state).toBe('ready')
    expect(recovered.humanReady).toBe(true)
    expect(recovered.petReady).toBe(true)
    expect(existsSync(join(modelsRootDir, 'active'))).toBe(true)
  })

  it('detects corrupted cached model artifacts on restart and heals via re-download', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-people-mm-corrupt-'))
    tempDirs.push(root)
    const { specs, blobs } = makeTestArtifacts()

    const server = createServer((req, res) => {
      const urlPath = (req.url ?? '').replace(/^\//, '')
      const match = specs.find((s) => urlPath.endsWith(s.downloadUrlPath))
      if (!match) {
        res.statusCode = 404
        res.end('Not Found')
        return
      }
      const data = blobs.get(match.relativePath)!
      res.setHeader('Content-Length', String(data.length))
      res.end(data)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const modelsRootDir = join(root, 'models')
    const settingsPath = join(root, 'people-settings.json')

    const m1 = new PeopleModelManager({
      modelsRootDir,
      settingsPath,
      artifacts: specs,
      baseDownloadUrl: `http://127.0.0.1:${addr.port}`,
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowLoopbackHttpForTests: true
    })
    await m1.initialize()
    expect((await m1.downloadAllModels()).state).toBe('ready')

    // Corrupt a single byte in the installed DINOv2 model (same byte size, bad SHA-256)
    const dinoSpec = specs.find((s) => s.key === 'dinov2_small')!
    const dinoPath = join(modelsRootDir, 'active', dinoSpec.relativePath)
    const mutated = Buffer.from(blobs.get(dinoSpec.relativePath)!)
    mutated[mutated.length - 1] = mutated[mutated.length - 1]! ^ 0xff
    writeFileSync(dinoPath, mutated)

    const m2 = new PeopleModelManager({
      modelsRootDir,
      settingsPath,
      artifacts: specs,
      baseDownloadUrl: `http://127.0.0.1:${addr.port}`,
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowLoopbackHttpForTests: true
    })
    const statusAfterCorrupt = await m2.initialize()
    expect(statusAfterCorrupt.state).toBe('error')
    expect(statusAfterCorrupt.humanReady).toBe(true)
    expect(statusAfterCorrupt.petReady).toBe(false)
    expect(statusAfterCorrupt.error).toMatch(
      /corrupt|integrity|checksum|sha-256|repair|re-download/i
    )

    // Retry re-downloads the corrupted artifact and restores ready state
    const healed = await m2.downloadAllModels()
    expect(healed.state).toBe('ready')
    expect(healed.humanReady).toBe(true)
    expect(healed.petReady).toBe(true)
    expect(healed.error).toBeNull()
  })
})
