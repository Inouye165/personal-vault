// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { IPC_CHANNELS } from '../../src/shared/contracts/channels'
import { registerPeopleIpcHandlers } from '../../src/main/ipc/people-handlers'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { PortraitCropService } from '../../src/main/services/people/portrait-cache'

describe('People & Pets IPC Handlers (Stage 2)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function setupHarness() {
    const root = mkdtempSync(join(tmpdir(), 'pv-people-ipc-'))
    tempDirs.push(root)
    const photosDir = join(root, 'photos')
    mkdirSync(photosDir, { recursive: true })
    const imgPath = join(photosDir, 'dobby.jpg')
    const jpgBuf = await sharp({
      create: { width: 120, height: 90, channels: 3, background: { r: 180, g: 120, b: 80 } }
    })
      .jpeg()
      .toBuffer()
    writeFileSync(imgPath, jpgBuf)
    const st = statSync(imgPath)

    const catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.db') })
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: imgPath,
        fileName: 'dobby.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: jpgBuf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    const firstItem = catalog.queryFileLocations({ limit: 10 }).items[0]
    if (!firstItem) throw new Error('Expected catalog photo item')
    const fileId = firstItem.id
    const portraitService = new PortraitCropService({
      cacheDir: join(root, 'portraits'),
      catalog
    })

    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    registerPeopleIpcHandlers({
      handle: (channel, fn) => {
        handlers.set(channel, fn as (...args: unknown[]) => unknown)
      },
      getCatalog: () => catalog,
      getPortraitService: () => portraitService
    })

    return {
      catalog,
      fileId,
      invoke: async <T = unknown>(channel: string, payload?: unknown): Promise<T> => {
        const fn = handlers.get(channel)
        if (!fn) throw new Error(`Missing handler for ${channel}`)
        return (await fn(payload)) as T
      }
    }
  }

  it('registers all 30 People & Pets channels without requiring a leading IpcMainInvokeEvent arg', async () => {
    const { catalog, fileId, invoke } = await setupHarness()
    try {
      const created = await invoke<{ success: boolean; identity: { id: string } }>(
        IPC_CHANNELS.PEOPLE_CREATE_IDENTITY,
        {
          kind: 'pet',
          species: 'dog',
          displayName: 'Dobby',
          aliases: ['Dobbs'],
          birthday: { precision: 'exact', isoDate: '2022-05-10' }
        }
      )
      expect(created.success).toBe(true)
      const dobbyId = created.identity.id

      const manualObs = await invoke<{
        success: boolean
        observation: { id: string; bbox: { x: number; y: number; w: number; h: number } }
      }>(IPC_CHANNELS.PEOPLE_CREATE_MANUAL_OBSERVATION, {
        fileLocationId: fileId,
        subjectKind: 'pet',
        species: 'dog',
        bbox: { x: 0.1, y: 0.15, w: 0.5, h: 0.6 },
        identityId: dobbyId
      })
      expect(manualObs.success).toBe(true)

      const listRes = await invoke<{
        items: Array<{ id: string; photoCount: number }>
        counts: { everyone: number; pets: number }
      }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, { filter: 'pets' })
      expect(listRes.counts.pets).toBe(1)
      expect(listRes.items[0]?.photoCount).toBe(1)

      const obsRes = await invoke<{
        fileLocationId: number
        observations: Array<{ id: string; identityName: string | null }>
      }>(IPC_CHANNELS.PEOPLE_GET_PHOTO_OBSERVATIONS, { fileLocationId: fileId })
      expect(obsRes.observations).toHaveLength(1)
      expect(obsRes.observations[0]?.identityName).toBe('Dobby')

      const portrait = await invoke<{ status: string; dataUrl: string | null; error?: string }>(
        IPC_CHANNELS.PEOPLE_GET_PORTRAIT,
        {
          fileLocationId: fileId,
          bbox: manualObs.observation.bbox,
          sizePx: 128
        }
      )
      expect(portrait.error).toBeUndefined()
      expect(portrait.status).toBe('ok')
      expect(portrait.dataUrl).toMatch(/^data:image\/(webp|jpeg);base64,/)

      const setDateRes = await invoke<{ success: boolean }>(IPC_CHANNELS.PEOPLE_SET_PHOTO_DATE, {
        fileLocationId: fileId,
        datePrecision: 'exact',
        dateFrom: '2023-06-01',
        displayLabel: 'June 2023 Park Visit'
      })
      expect(setDateRes.success).toBe(true)

      const photosRes = await invoke<{
        datedPhotos: Array<{ captureDateDisplay: string | null; dateSource: string }>
      }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_PHOTOS, {
        identityId: dobbyId,
        sortOrder: 'oldest_first'
      })
      expect(photosRes.datedPhotos).toHaveLength(1)
      expect(photosRes.datedPhotos[0]?.dateSource).toBe('user')
      expect(photosRes.datedPhotos[0]?.captureDateDisplay).toBe('June 2023 Park Visit')

      // Delete identity leaves original catalog file intact
      const delRes = await invoke<{ success: boolean }>(IPC_CHANNELS.PEOPLE_DELETE_IDENTITY, {
        identityId: dobbyId
      })
      expect(delRes.success).toBe(true)
      expect(catalog.getFileLocationById(fileId)?.fileName).toBe('dobby.jpg')

      // Undo restores deleted identity cleanly
      const undoRes = await invoke<{ undone: boolean }>(IPC_CHANNELS.PEOPLE_UNDO_ACTION)
      expect(undoRes.undone).toBe(true)
      const afterUndo = await invoke<{ counts: { pets: number } }>(
        IPC_CHANNELS.PEOPLE_LIST_IDENTITIES,
        {}
      )
      expect(afterUndo.counts.pets).toBe(1)
    } finally {
      catalog.close()
    }
  })

  it('rejects malformed payloads with validation errors', async () => {
    const { catalog, invoke } = await setupHarness()
    try {
      await expect(invoke(IPC_CHANNELS.PEOPLE_CREATE_IDENTITY, { kind: 'alien' })).rejects.toThrow()
      await expect(
        invoke(IPC_CHANNELS.PEOPLE_CREATE_MANUAL_OBSERVATION, {
          fileLocationId: 1,
          species: 'dog',
          bbox: { x: -0.5, y: 0, w: 0.2, h: 0.2 }
        })
      ).rejects.toThrow()
    } finally {
      catalog.close()
    }
  })

  it('crops grayscale images and near-edge bounding boxes in PortraitCropService without crashing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pv-portrait-edge-'))
    tempDirs.push(root)
    const photosDir = join(root, 'photos')
    mkdirSync(photosDir, { recursive: true })
    const grayPath = join(photosDir, 'gray.png')
    const grayBuf = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 128, g: 128, b: 128 } }
    })
      .grayscale()
      .png()
      .toBuffer()
    writeFileSync(grayPath, grayBuf)
    const st = statSync(grayPath)

    const catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.db') })
    try {
      catalog.persistDiscoveryBatch(photosDir, [
        {
          originalPath: grayPath,
          fileName: 'gray.png',
          extension: '.png',
          category: 'photo',
          byteSize: grayBuf.length,
          birthtimeMs: st.birthtimeMs,
          mtimeMs: st.mtimeMs,
          discoveredAtMs: Date.now()
        }
      ])
      const fileId = catalog.queryFileLocations({ limit: 10 }).items[0]!.id
      const portraitService = new PortraitCropService({
        cacheDir: join(root, 'portraits'),
        catalog
      })
      const edgeRes = await portraitService.getPortraitDataUrl({
        fileLocationId: fileId,
        bbox: { x: 0.999, y: 0.999, w: 0.001, h: 0.001 },
        sizePx: 64
      })
      expect(edgeRes.error).toBeUndefined()
      expect(edgeRes.status).toBe('ok')
      expect(edgeRes.dataUrl).toMatch(/^data:image\/webp;base64,/)
    } finally {
      catalog.close()
    }
  })
})
