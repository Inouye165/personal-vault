/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import sharp from 'sharp'
import { ThumbnailCoordinator } from '../../src/main/services/thumbnails/coordinator'

describe('ThumbnailCoordinator releaseOneIdleWorker', () => {
  let tempDir: string
  let cacheDir: string
  let photosDir: string
  let coordinator: ThumbnailCoordinator

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-coordinator-release-test-'))
    cacheDir = join(tempDir, 'cache')
    photosDir = join(tempDir, 'photos')
    mkdirSync(photosDir, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })
    coordinator = new ThumbnailCoordinator({
      cacheDir,
      approvedRoots: [photosDir],
      maxActiveJobs: 2,
      maxQueuedJobs: 10
    })
  })

  afterEach(async () => {
    if (coordinator) {
      await coordinator.shutdown()
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('removes terminated idle workers and allows subsequent jobs to proceed without deadlocking', async () => {
    const samples: Array<{ path: string; size: number }> = []
    for (let i = 0; i < 3; i++) {
      const imgPath = join(photosDir, `sample-${i}.jpg`)
      const imgBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: { r: 40 + i * 30, g: 80, b: 160 }
        }
      })
        .jpeg()
        .toBuffer()
      writeFileSync(imgPath, imgBuf)
      samples.push({ path: imgPath, size: imgBuf.length })
    }
    const [s0, s1, s2] = samples
    if (!s0 || !s1 || !s2) {
      throw new Error('Expected 3 synthetic image samples')
    }

    // Saturate maxActiveJobs (2) with concurrent worker jobs so two idle workers stay in the pool.
    const initialResults = await Promise.all([
      coordinator.requestFingerprint({
        locationId: 1,
        sourcePath: s0.path,
        expectedByteSize: s0.size,
        expectedMtimeMs: null,
        expectedSha256: null,
        priority: 'high'
      }),
      coordinator.requestFingerprint({
        locationId: 2,
        sourcePath: s1.path,
        expectedByteSize: s1.size,
        expectedMtimeMs: null,
        expectedSha256: null,
        priority: 'high'
      })
    ])
    expect(initialResults.every((r) => r.status === 'ready')).toBe(true)
    expect(coordinator.getDiagnostics().liveWorkers).toBeGreaterThanOrEqual(1)

    // Release all idle workers one by one until none remain.
    let releasedCount = 0
    while (await coordinator.releaseOneIdleWorker()) {
      releasedCount++
      expect(releasedCount).toBeLessThanOrEqual(4)
    }
    expect(releasedCount).toBeGreaterThanOrEqual(1)

    const diagAfterRelease = coordinator.getDiagnostics()
    expect(diagAfterRelease.terminatingWorkers).toBe(0)
    expect(diagAfterRelease.liveWorkers).toBe(0)

    // Subsequent job must spawn a fresh worker cleanly rather than deadlocking behind stale terminating entries.
    const nextResult = await coordinator.requestFingerprint({
      locationId: 3,
      sourcePath: s2.path,
      expectedByteSize: s2.size,
      expectedMtimeMs: null,
      expectedSha256: null,
      priority: 'high'
    })
    expect(nextResult.status).toBe('ready')
  }, 20000)
})
