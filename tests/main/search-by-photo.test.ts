// @vitest-environment node
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { join } from 'node:path'
import { resolveVerifiedClipModelDir } from '../helpers/verified-model-paths'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { SemanticModelManager } from '../../src/main/services/semantic/model-manager'
import { SemanticSearchCoordinator } from '../../src/main/services/semantic/search-coordinator'
import { ThumbnailCoordinator } from '../../src/main/services/thumbnails/coordinator'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID,
  SEMANTIC_MODEL_COMMIT,
  SEMANTIC_PREPROCESSING_VERSION,
  REQUIRED_MODEL_ARTIFACTS,
  computeManifestSha256
} from '../../src/main/services/semantic/manifest'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'

const REAL_MODEL_DIR = resolveVerifiedClipModelDir()
const itIfRealClipModel = existsSync(REAL_MODEL_DIR) ? it : it.skip

describe('Find similar & Search with a photo (SemanticSearchCoordinator.searchByPhoto)', () => {
  let tempDir: string
  let modelsRootDir: string
  let sourcesDir: string
  let externalDir: string
  let cacheDir: string
  let catalogPath: string
  let catalog: CatalogDatabase
  let modelManager: SemanticModelManager
  let thumbnailCoordinator: ThumbnailCoordinator
  let coordinator: SemanticSearchCoordinator

  const manifestSha256 = computeManifestSha256(REQUIRED_MODEL_ARTIFACTS)

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-test-photo-sim-'))
    modelsRootDir = join(tempDir, 'models')
    sourcesDir = join(tempDir, 'sources')
    externalDir = join(tempDir, 'external')
    cacheDir = join(tempDir, 'cache')
    mkdirSync(modelsRootDir, { recursive: true })
    mkdirSync(sourcesDir, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })

    catalogPath = join(tempDir, 'catalog.sqlite')
    catalog = CatalogDatabase.open({ catalogPath })

    modelManager = new SemanticModelManager({
      modelsRootDir,
      getApprovedRoots: () => [sourcesDir, REAL_MODEL_DIR],
      getVaultRoot: () => null
    })

    thumbnailCoordinator = new ThumbnailCoordinator({
      cacheDir,
      approvedRoots: [sourcesDir],
      maxActiveJobs: 1,
      maxQueuedJobs: 8
    })

    coordinator = new SemanticSearchCoordinator({
      catalog,
      modelManager,
      thumbnailCoordinator
    })
  })

  afterEach(async () => {
    try {
      await coordinator.shutdown()
    } catch {
      // ignore
    }
    try {
      await thumbnailCoordinator.shutdown()
    } catch {
      // ignore
    }
    try {
      catalog.close()
    } catch {
      // ignore
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  function makeUnitVector(primaryIndex: number): Float32Array {
    const raw = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
    raw[primaryIndex % SEMANTIC_EMBEDDING_DIMENSIONS] = 1
    return normalizeEmbeddingVector(raw)
  }

  function addCatalogPhoto(fileName: string, vector?: Float32Array): number {
    const originalPath = join(sourcesDir, fileName)
    writeFileSync(originalPath, `synthetic:${fileName}`)
    const st = statSync(originalPath)
    catalog.persistDiscoveryBatch(sourcesDir, [
      {
        originalPath,
        fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: st.size,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])

    const sha256 = fileName
      .padEnd(64, 'a')
      .replace(/[^a-f0-9]/gi, 'b')
      .slice(0, 64)
    catalog.recordHashObservation({
      originalPath,
      sha256,
      observedByteSize: st.size,
      observedMtimeMs: st.mtimeMs,
      hashedAtMs: Date.now()
    })

    const loc = catalog.getFileLocationByPath(originalPath)!
    if (vector) {
      catalog.savePhotoSemanticEmbedding({
        fileId: loc.id,
        fileLocationId: loc.id,
        discoveryObservationId: loc.discoveryObservationId,
        contentSha256: sha256,
        contentRevision: `rev:${loc.discoveryObservationId}:${st.size}:${st.mtimeMs}:${sha256}`,
        sourcePath: originalPath,
        observedByteSize: st.size,
        observedMtimeMs: st.mtimeMs,
        modelId: SEMANTIC_MODEL_ID,
        modelCommit: SEMANTIC_MODEL_COMMIT,
        modelManifestSha256: manifestSha256,
        preprocessingVersion: SEMANTIC_PREPROCESSING_VERSION,
        embeddingDimensions: SEMANTIC_EMBEDDING_DIMENSIONS,
        vector
      })
    }
    return loc.id
  }

  it('returns model_missing with zero downloads when visual search model is not provisioned', async () => {
    const photoId = addCatalogPhoto('ref_sunset.jpg')
    const result = await coordinator.searchByPhoto({
      source: { kind: 'library', fileLocationId: photoId },
      limit: 20,
      offset: 0
    })

    expect(result.modelStatus).toBe('unprovisioned')
    expect(result.items).toEqual([])
    expect(modelManager.getStatus().state).toBe('missing')
  })

  itIfRealClipModel(
    'finds visually similar catalog photos for a library photo and excludes the source photo',
    async () => {
      await modelManager.initialize()
      const imported = await modelManager.importFromDirectory(REAL_MODEL_DIR)
      expect(imported.state).toBe('ready')

      const refId = addCatalogPhoto('IMG_2041.jpg', makeUnitVector(10))
      const closeId = addCatalogPhoto('IMG_2042.jpg', makeUnitVector(10))
      const orthogonalId = addCatalogPhoto('distant_01.jpg', makeUnitVector(20))

      const res = await coordinator.searchByPhoto({
        source: { kind: 'library', fileLocationId: refId },
        limit: 20,
        offset: 0
      })

      expect(res.modelStatus).toBe('ready')
      expect(res.reference.fileName).toBe('IMG_2041.jpg')
      expect(res.reference.fileLocationId).toBe(refId)
      expect(res.items.some((i) => i.photo.id === refId)).toBe(false)
      expect(res.items.map((i) => i.photo.id)).toContain(closeId)
      const closeRank = res.items.findIndex((i) => i.photo.id === closeId)
      const distantRank = res.items.findIndex((i) => i.photo.id === orthogonalId)
      if (distantRank !== -1) {
        expect(closeRank).toBeLessThan(distantRank)
      }
    },
    30000
  )

  itIfRealClipModel(
    'rejects unknown external queryToken cleanly without reading disk',
    async () => {
      await modelManager.initialize()
      await modelManager.importFromDirectory(REAL_MODEL_DIR)

      await expect(
        coordinator.searchByPhoto(
          {
            source: { kind: 'external', queryToken: 'non-existent-token' },
            limit: 20,
            offset: 0
          },
          () => null
        )
      ).rejects.toThrow(/selected photo is no longer available/i)
    }
  )

  itIfRealClipModel(
    'embeds an external photo read-only and matches indexed catalog photos without importing the external photo',
    async () => {
      await modelManager.initialize()
      const imported = await modelManager.importFromDirectory(REAL_MODEL_DIR)
      expect(imported.state).toBe('ready')

      const extPath = join(externalDir, 'picked_from_disk.jpg')
      const extBuf = await sharp({
        create: { width: 120, height: 120, channels: 3, background: { r: 220, g: 120, b: 40 } }
      })
        .jpeg({ quality: 90 })
        .toBuffer()
      writeFileSync(extPath, extBuf)
      const beforeStat = statSync(extPath)

      const libraryId = addCatalogPhoto('orange_match.jpg', makeUnitVector(5))

      const res = await coordinator.searchByPhoto(
        {
          source: { kind: 'external', queryToken: 'tok-ext-1' },
          limit: 20,
          offset: 0,
          minScore: -1.0
        },
        (tok) =>
          tok === 'tok-ext-1'
            ? {
                filePath: extPath,
                fileName: 'picked_from_disk.jpg',
                previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ=='
              }
            : null
      )

      expect(res.modelStatus).toBe('ready')
      expect(res.reference.kind).toBe('external')
      expect(res.reference.fileName).toBe('picked_from_disk.jpg')
      expect(res.items.map((i) => i.photo.id)).toContain(libraryId)
      expect(catalog.getFileLocationByPath(extPath)).toBeNull()
      const afterStat = statSync(extPath)
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
      expect(afterStat.size).toBe(beforeStat.size)
    },
    30000
  )
})
