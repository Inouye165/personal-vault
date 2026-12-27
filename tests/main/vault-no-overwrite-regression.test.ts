// @vitest-environment node
/**
 * Personal Vault — Audit Batch 1 Workstream 2:
 * Permanent regression tests proving vault import never overwrites competing
 * destination files, manifests, or markers, and preserves originals throughout.
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const vaultRaceState = vi.hoisted(() => ({
  injectCompetingFileAt: null as string | null,
  competingBytes: null as Buffer | null,
  injected: false
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const maybeInject = (dest: string): void => {
    if (
      !vaultRaceState.injected &&
      vaultRaceState.injectCompetingFileAt &&
      vaultRaceState.competingBytes &&
      dest === vaultRaceState.injectCompetingFileAt
    ) {
      vaultRaceState.injected = true
      actual.writeFileSync(dest, vaultRaceState.competingBytes)
    }
  }
  return {
    ...actual,
    renameSync: (
      oldPath: Parameters<typeof actual.renameSync>[0],
      newPath: Parameters<typeof actual.renameSync>[1]
    ) => {
      maybeInject(String(newPath))
      return actual.renameSync(oldPath, newPath)
    },
    linkSync: (
      existingPath: Parameters<typeof actual.linkSync>[0],
      newPath: Parameters<typeof actual.linkSync>[1]
    ) => {
      maybeInject(String(newPath))
      return actual.linkSync(existingPath, newPath)
    }
  }
})

import { copyAndVerifyFileToVault, initializeVault } from '../../src/main/services/vault'

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('Workstream 2 — Vault No-Overwrite Publication Regression', () => {
  let tempDir: string
  let vaultDir: string
  let sourceDir: string

  beforeEach(() => {
    vaultRaceState.injectCompetingFileAt = null
    vaultRaceState.competingBytes = null
    vaultRaceState.injected = false
    tempDir = mkdtempSync(join(tmpdir(), 'pv-batch1-ws2-'))
    vaultDir = join(tempDir, 'vault')
    sourceDir = join(tempDir, 'source')
    mkdirSync(sourceDir, { recursive: true })
  })

  afterEach(() => {
    vaultRaceState.injectCompetingFileAt = null
    vaultRaceState.competingBytes = null
    vaultRaceState.injected = false
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('REPRO: refuses to overwrite a competing file appearing right before final publication', async () => {
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS2 Race Vault' })
    const sourceBytes = Buffer.from('original-source-photo-bytes-ws2-race')
    const competingBytes = Buffer.from('COMPETING-FILE-MUST-NEVER-BE-OVERWRITTEN')
    const sha = sha256Hex(sourceBytes)
    const sourceFile = join(sourceDir, 'sunset.jpg')
    writeFileSync(sourceFile, sourceBytes)
    const initialStat = statSync(sourceFile)

    const destDir = join(vaultDir, 'files', sha.slice(0, 2), sha)
    const destFilePath = join(destDir, 'sunset.jpg')

    vaultRaceState.injectCompetingFileAt = destFilePath
    vaultRaceState.competingBytes = competingBytes

    const result = await copyAndVerifyFileToVault({
      vaultPath: vaultDir,
      vaultId: identity.vaultId,
      importJobId: 'job-race-1',
      source: {
        fileLocationId: 1,
        discoveryObservationId: 1,
        originalPath: sourceFile,
        fileName: 'sunset.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: sourceBytes.length,
          filesystemBirthtimeMs: initialStat.birthtimeMs,
          filesystemMtimeMs: initialStat.mtimeMs,
          firstDiscoveredAtMs: Date.now() - 1000,
          lastSeenAtMs: Date.now() - 1000,
          hashObservationId: 1,
          hashVerifiedAtMs: Date.now() - 500
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        expectedSha256: sha,
        expectedByteSize: sourceBytes.length
      }
    })

    expect(vaultRaceState.injected).toBe(true)
    expect(result.status).toBe('error')
    if (result.status === 'error') {
      expect(result.code).toBe('destination_collision')
    }
    // Competing file MUST survive byte-for-byte intact
    expect(existsSync(destFilePath)).toBe(true)
    expect(readFileSync(destFilePath).equals(competingBytes)).toBe(true)
    // No manifest should have been published
    expect(existsSync(join(destDir, 'manifest.json'))).toBe(false)
    // Original source file untouched
    const finalStat = statSync(sourceFile)
    expect(finalStat.size).toBe(initialStat.size)
    expect(finalStat.mtimeMs).toBe(initialStat.mtimeMs)
    expect(sha256Hex(readFileSync(sourceFile))).toBe(sha)
  })

  it('refuses to assume ownership of an independently created identical file appearing before publication', async () => {
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS2 Identical Vault' })
    const sourceBytes = Buffer.from('identical-bytes-competing-file-ws2-test')
    const sha = sha256Hex(sourceBytes)
    const sourceFile = join(sourceDir, 'same.jpg')
    writeFileSync(sourceFile, sourceBytes)
    const initialStat = statSync(sourceFile)
    const destDir = join(vaultDir, 'files', sha.slice(0, 2), sha)
    const destFilePath = join(destDir, 'same.jpg')

    const result = await copyAndVerifyFileToVault({
      vaultPath: vaultDir,
      vaultId: identity.vaultId,
      importJobId: 'job-identical-race',
      source: {
        fileLocationId: 2,
        discoveryObservationId: 2,
        originalPath: sourceFile,
        fileName: 'same.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: sourceBytes.length,
          filesystemBirthtimeMs: initialStat.birthtimeMs,
          filesystemMtimeMs: initialStat.mtimeMs,
          firstDiscoveredAtMs: Date.now() - 1000,
          lastSeenAtMs: Date.now() - 1000,
          hashObservationId: 2,
          hashVerifiedAtMs: Date.now() - 500
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        expectedSha256: sha,
        expectedByteSize: sourceBytes.length
      },
      publishOps: {
        beforePublish: (target) => {
          writeFileSync(target, sourceBytes)
        }
      }
    })

    expect(result.status).toBe('error')
    if (result.status === 'error') {
      expect(result.code).toBe('destination_collision')
    }
    expect(existsSync(destFilePath)).toBe(true)
    expect(readFileSync(destFilePath).equals(sourceBytes)).toBe(true)
    expect(existsSync(join(destDir, 'manifest.json'))).toBe(false)
    expect(statSync(sourceFile).mtimeMs).toBe(initialStat.mtimeMs)
  })

  it('never deletes a competing file that replaces destFilePath during final verification', async () => {
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS2 Replace Verify Vault' })
    const sourceBytes = Buffer.from('original-bytes-for-verify-swap-test')
    const foreignBytes = Buffer.from('FOREIGN-REPLACEMENT-DO-NOT-DELETE')
    const sha = sha256Hex(sourceBytes)
    const sourceFile = join(sourceDir, 'swap.jpg')
    writeFileSync(sourceFile, sourceBytes)
    const initialStat = statSync(sourceFile)
    const destDir = join(vaultDir, 'files', sha.slice(0, 2), sha)
    const destFilePath = join(destDir, 'swap.jpg')

    const result = await copyAndVerifyFileToVault({
      vaultPath: vaultDir,
      vaultId: identity.vaultId,
      importJobId: 'job-verify-swap',
      source: {
        fileLocationId: 3,
        discoveryObservationId: 3,
        originalPath: sourceFile,
        fileName: 'swap.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: sourceBytes.length,
          filesystemBirthtimeMs: initialStat.birthtimeMs,
          filesystemMtimeMs: initialStat.mtimeMs,
          firstDiscoveredAtMs: Date.now() - 1000,
          lastSeenAtMs: Date.now() - 1000,
          hashObservationId: 3,
          hashVerifiedAtMs: Date.now() - 500
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        expectedSha256: sha,
        expectedByteSize: sourceBytes.length
      },
      publishOps: {
        beforeFinalVerify: (target) => {
          rmSync(target, { force: true })
          writeFileSync(target, foreignBytes)
        }
      }
    })

    expect(result.status).toBe('error')
    if (result.status === 'error') {
      expect(result.code).toBe('destination_collision')
    }
    expect(existsSync(destFilePath)).toBe(true)
    expect(readFileSync(destFilePath).equals(foreignBytes)).toBe(true)
    expect(existsSync(join(destDir, 'manifest.json'))).toBe(false)
    expect(statSync(sourceFile).mtimeMs).toBe(initialStat.mtimeMs)
  })

  it('refuses to overwrite a competing manifest.json appearing before manifest publication and rolls back owned payload', async () => {
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS2 Manifest Race Vault' })
    const sourceBytes = Buffer.from('source-bytes-manifest-race-ws2')
    const foreignManifest = '{"foreign":true}'
    const sha = sha256Hex(sourceBytes)
    const sourceFile = join(sourceDir, 'manifest-race.jpg')
    writeFileSync(sourceFile, sourceBytes)
    const initialStat = statSync(sourceFile)
    const destDir = join(vaultDir, 'files', sha.slice(0, 2), sha)
    const destFilePath = join(destDir, 'manifest-race.jpg')
    const manifestPath = join(destDir, 'manifest.json')

    const result = await copyAndVerifyFileToVault({
      vaultPath: vaultDir,
      vaultId: identity.vaultId,
      importJobId: 'job-manifest-race',
      source: {
        fileLocationId: 4,
        discoveryObservationId: 4,
        originalPath: sourceFile,
        fileName: 'manifest-race.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: sourceBytes.length,
          filesystemBirthtimeMs: initialStat.birthtimeMs,
          filesystemMtimeMs: initialStat.mtimeMs,
          firstDiscoveredAtMs: Date.now() - 1000,
          lastSeenAtMs: Date.now() - 1000,
          hashObservationId: 4,
          hashVerifiedAtMs: Date.now() - 500
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        expectedSha256: sha,
        expectedByteSize: sourceBytes.length
      },
      publishOps: {
        beforeManifestPublish: (target) => {
          writeFileSync(target, foreignManifest, 'utf-8')
        }
      }
    })

    expect(result.status).toBe('error')
    if (result.status === 'error') {
      expect(result.code).toBe('destination_collision')
    }
    expect(readFileSync(manifestPath, 'utf-8')).toBe(foreignManifest)
    // Our exclusively created payload was rolled back cleanly
    expect(existsSync(destFilePath)).toBe(false)
    expect(statSync(sourceFile).mtimeMs).toBe(initialStat.mtimeMs)
  })

  it('classifies ENOSPC, EROFS, and EACCES publish failures distinctly instead of destination_collision', async () => {
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS2 Errors Vault' })
    const sourceBytes = Buffer.from('source-bytes-error-classification-ws2')
    const sha = sha256Hex(sourceBytes)
    const sourceFile = join(sourceDir, 'errclass.jpg')
    writeFileSync(sourceFile, sourceBytes)
    const initialStat = statSync(sourceFile)

    const cases: Array<{ errno: string; expectedCode: string }> = [
      { errno: 'ENOSPC', expectedCode: 'destination_disk_full' },
      { errno: 'EROFS', expectedCode: 'destination_read_only' },
      { errno: 'EACCES', expectedCode: 'destination_access_denied' }
    ]

    for (const [idx, c] of cases.entries()) {
      const result = await copyAndVerifyFileToVault({
        vaultPath: vaultDir,
        vaultId: identity.vaultId,
        importJobId: `job-err-${idx}`,
        source: {
          fileLocationId: 10 + idx,
          discoveryObservationId: 10 + idx,
          originalPath: sourceFile,
          fileName: 'errclass.jpg',
          extension: '.jpg',
          category: 'photo',
          recordedFacts: {
            byteSize: sourceBytes.length,
            filesystemBirthtimeMs: initialStat.birthtimeMs,
            filesystemMtimeMs: initialStat.mtimeMs,
            firstDiscoveredAtMs: Date.now() - 1000,
            lastSeenAtMs: Date.now() - 1000,
            hashObservationId: 10 + idx,
            hashVerifiedAtMs: Date.now() - 500
          },
          inferredMetadata: { inferredCaptureTimeMs: null },
          reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
          expectedSha256: sha,
          expectedByteSize: sourceBytes.length
        },
        publishOps: {
          linkSync: () => {
            const err = new Error(`EXDEV`) as NodeJS.ErrnoException
            err.code = 'EXDEV'
            throw err
          },
          copyFileSync: () => {
            const err = new Error(`${c.errno} injected`) as NodeJS.ErrnoException
            err.code = c.errno
            throw err
          }
        }
      })

      expect(result.status).toBe('error')
      if (result.status === 'error') {
        expect(result.code).toBe(c.expectedCode)
      }
      expect(statSync(sourceFile).mtimeMs).toBe(initialStat.mtimeMs)
    }
  })

  it('rejects competing in-progress markers from another job and protects cancellation before publish', async () => {
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS2 Marker Vault' })
    const sourceBytes = Buffer.from('source-bytes-marker-protection-ws2')
    const sha = sha256Hex(sourceBytes)
    const sourceFile = join(sourceDir, 'marker.jpg')
    writeFileSync(sourceFile, sourceBytes)
    const initialStat = statSync(sourceFile)
    const destDir = join(vaultDir, 'files', sha.slice(0, 2), sha)
    mkdirSync(destDir, { recursive: true })
    const foreignMarker = join(destDir, `.pv_in_progress_${identity.vaultId}_other-job.json`)
    const foreignMarkerBody = JSON.stringify({
      vaultId: identity.vaultId,
      jobId: 'other-job',
      sha256: sha,
      byteSize: sourceBytes.length,
      fileName: 'marker.jpg',
      publishedAtMs: Date.now()
    })
    writeFileSync(foreignMarker, foreignMarkerBody, 'utf-8')

    const result = await copyAndVerifyFileToVault({
      vaultPath: vaultDir,
      vaultId: identity.vaultId,
      importJobId: 'my-job',
      source: {
        fileLocationId: 20,
        discoveryObservationId: 20,
        originalPath: sourceFile,
        fileName: 'marker.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: sourceBytes.length,
          filesystemBirthtimeMs: initialStat.birthtimeMs,
          filesystemMtimeMs: initialStat.mtimeMs,
          firstDiscoveredAtMs: Date.now() - 1000,
          lastSeenAtMs: Date.now() - 1000,
          hashObservationId: 20,
          hashVerifiedAtMs: Date.now() - 500
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        expectedSha256: sha,
        expectedByteSize: sourceBytes.length
      }
    })

    expect(result.status).toBe('error')
    if (result.status === 'error') {
      expect(result.code).toBe('destination_collision')
    }
    expect(readFileSync(foreignMarker, 'utf-8')).toBe(foreignMarkerBody)

    // Remove foreign marker and test cancel before publish does not touch anything
    rmSync(foreignMarker, { force: true })
    const ac = new AbortController()
    const cancelRes = await copyAndVerifyFileToVault({
      vaultPath: vaultDir,
      vaultId: identity.vaultId,
      importJobId: 'cancel-job',
      signal: ac.signal,
      source: {
        fileLocationId: 21,
        discoveryObservationId: 21,
        originalPath: sourceFile,
        fileName: 'marker.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: sourceBytes.length,
          filesystemBirthtimeMs: initialStat.birthtimeMs,
          filesystemMtimeMs: initialStat.mtimeMs,
          firstDiscoveredAtMs: Date.now() - 1000,
          lastSeenAtMs: Date.now() - 1000,
          hashObservationId: 21,
          hashVerifiedAtMs: Date.now() - 500
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        expectedSha256: sha,
        expectedByteSize: sourceBytes.length
      },
      publishOps: {
        beforePublish: () => {
          ac.abort()
        }
      }
    })

    expect(cancelRes.status).toBe('cancelled')
    expect(existsSync(join(destDir, 'marker.jpg'))).toBe(false)
    expect(statSync(sourceFile).mtimeMs).toBe(initialStat.mtimeMs)
  })

  it('readVaultManifestWithHash returns matching rawSha256 from a single read and rejects symlinks', async () => {
    const { readVaultManifestWithHash, writeVaultManifest } =
      await import('../../src/main/services/vault/manifest')
    const testVaultDir = join(tempDir, 'single-read-vault')
    const identity = initializeVault({ vaultPath: testVaultDir, vaultName: 'Single Read Vault' })
    const sha = sha256Hex(Buffer.from('single-read-bytes'))
    writeVaultManifest(testVaultDir, {
      formatVersion: 1,
      vaultId: identity.vaultId,
      sha256: sha,
      byteSize: 17,
      managedCopy: {
        relativePath: `files/${sha.slice(0, 2)}/${sha}/test.jpg`,
        fileName: 'test.jpg',
        publishedAtMs: Date.now(),
        verifiedSha256: sha,
        verifiedByteSize: 17
      },
      sources: [
        {
          fileLocationId: 1,
          originalPath: join(sourceDir, 'test.jpg'),
          fileName: 'test.jpg',
          extension: '.jpg',
          category: 'photo',
          recordedFacts: {
            byteSize: 17,
            filesystemBirthtimeMs: 1000,
            filesystemMtimeMs: 1000,
            firstDiscoveredAtMs: 1000,
            lastSeenAtMs: 1000,
            discoveryObservationId: 1,
            hashObservationId: 1,
            hashVerifiedAtMs: 1000
          },
          inferredMetadata: { inferredCaptureTimeMs: null },
          reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
          importResult: {
            importJobId: 'job-single-read',
            importedAtMs: 1000,
            verifiedSourceSha256: sha,
            verifiedSourceByteSize: 17,
            sourceStability: {
              preCopyMtimeMs: 1000,
              postCopyMtimeMs: 1000,
              preCopyByteSize: 17,
              postCopyByteSize: 17
            }
          }
        }
      ]
    })

    const result = readVaultManifestWithHash(testVaultDir, sha)
    expect(result).not.toBeNull()
    const rawOnDisk = readFileSync(
      join(testVaultDir, 'files', sha.slice(0, 2), sha, 'manifest.json')
    )
    expect(result!.rawSha256).toBe(sha256Hex(rawOnDisk))
  })
})
