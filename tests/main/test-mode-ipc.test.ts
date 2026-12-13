// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/contracts/channels'
import { resolveTestModeConfig } from '../../src/main/test-mode'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.resetModules()
  delete process.env.PV_TEST_QUERY_PHOTO_PATH
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TEST MODE IPC boundary enforcement', () => {
  it('blocks outside paths for query photo, model imports, external document open, Google Drive, and export', async () => {
    const prodProfile = makeTempDir('pv-ipc-prod-')
    const testRoot = makeTempDir('pv-ipc-testroot-')
    const outsideDir = makeTempDir('pv-ipc-outside-')
    const outsidePhoto = join(outsideDir, 'real_photo.jpg')
    writeFileSync(outsidePhoto, 'not-even-decoded', 'utf8')
    mkdirSync(join(testRoot, 'profile'), { recursive: true })

    const testModeConfig = resolveTestModeConfig({
      argv: ['Personal Vault TEST.exe', '--test-mode', `--test-root=${testRoot}`],
      execPath: 'Personal Vault TEST.exe',
      env: {},
      productionUserDataDir: prodProfile,
      homeDir: 'C:\\Users\\ExampleUser'
    })
    expect(testModeConfig.enabled).toBe(true)

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    vi.doMock('electron', () => ({
      app: { getVersion: () => '0.1.2' },
      dialog: {
        showOpenDialog: vi.fn().mockResolvedValue({ canceled: false, filePaths: [outsidePhoto] })
      },
      shell: { openPath: vi.fn().mockResolvedValue('') },
      ipcMain: {
        handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown> | unknown) => {
          handlers.set(channel, fn)
        },
        on: vi.fn()
      }
    }))

    const { registerIpcHandlers } = await import('../../src/main/ipc/handlers')

    const mockCatalog = {
      isClosed: () => false,
      getFileLocationById: () => ({
        id: 99,
        originalPath: outsidePhoto,
        fileName: 'real_photo.jpg'
      }),
      getScanJob: () => ({
        id: 7,
        roots: [outsideDir]
      })
    } as unknown as import('../../src/main/services/catalog').CatalogDatabase

    const mockModelMgr = {
      getStatus: () => ({ state: 'unprovisioned' }),
      importFromDirectory: vi.fn()
    }

    const mockCoordinator = {
      resumeScan: vi.fn()
    } as unknown as import('../../src/main/services/jobs').ScanJobCoordinator

    const mockVideoCoordinator = {
      preparePlayback: vi.fn()
    } as unknown as import('../../src/main/services/video').VideoPlaybackCoordinator

    registerIpcHandlers({
      validateSender: () => true,
      catalog: mockCatalog,
      coordinator: mockCoordinator,
      videoPlaybackCoordinator: mockVideoCoordinator,
      semanticModelManager:
        mockModelMgr as unknown as import('../../src/main/services/semantic').SemanticModelManager,
      ocrModelManager:
        mockModelMgr as unknown as import('../../src/main/services/documents/ocr').OcrModelManager,
      docSemanticModelManager:
        mockModelMgr as unknown as import('../../src/main/services/documents/semantic').DocSemanticModelManager,
      googleDriveAuth: {
        connect: vi.fn()
      } as unknown as import('../../src/main/services/backup/google-drive-auth').GoogleDriveAuthService,
      exportCoordinator: {
        startExport: vi.fn()
      } as unknown as import('../../src/main/services/export').ExportCoordinator,
      selectDirectory: async () => outsideDir,
      selectOcrModelDirectory: async () => outsideDir,
      selectDocSemanticModelDirectory: async () => outsideDir,
      testModeConfig
    })

    const dummyEvent = {}

    // 1. Search with a photo (both dialog and PV_TEST_QUERY_PHOTO_PATH override)
    await expect(handlers.get(IPC_CHANNELS.SEMANTIC_PICK_QUERY_PHOTO)!(dummyEvent)).rejects.toThrow(
      /TEST MODE blocked search photo/i
    )
    process.env.PV_TEST_QUERY_PHOTO_PATH = outsidePhoto
    await expect(handlers.get(IPC_CHANNELS.SEMANTIC_PICK_QUERY_PHOTO)!(dummyEvent)).rejects.toThrow(
      /TEST MODE blocked search photo/i
    )

    // 2. All three manual model imports must reject outside paths before touching disk
    await expect(handlers.get(IPC_CHANNELS.SEMANTIC_MODEL_IMPORT)!(dummyEvent)).rejects.toThrow(
      /TEST MODE blocked photo search model folder/i
    )
    await expect(handlers.get(IPC_CHANNELS.OCR_MODEL_IMPORT)!(dummyEvent)).rejects.toThrow(
      /TEST MODE blocked OCR model folder/i
    )
    await expect(handlers.get(IPC_CHANNELS.DOC_SEMANTIC_MODEL_IMPORT)!(dummyEvent)).rejects.toThrow(
      /TEST MODE blocked document search model folder/i
    )
    expect(mockModelMgr.importFromDirectory).not.toHaveBeenCalled()

    // 3. External document open must block outside path
    await expect(
      handlers.get(IPC_CHANNELS.DOCUMENTS_OPEN)!(dummyEvent, { fileLocationId: 99 })
    ).rejects.toThrow(/TEST MODE blocked document/i)

    // 4. Google Drive connect must be blocked in TEST MODE
    await expect(handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT)!(dummyEvent)).rejects.toThrow(
      /TEST MODE blocks real Google Drive/i
    )

    // 5. Export outside testRoot must be blocked
    await expect(
      handlers.get(IPC_CHANNELS.EXPORT_START)!(dummyEvent, {
        parentDir: outsideDir,
        bundleFolderName: 'export-bundle',
        fileLocationIds: [1]
      })
    ).rejects.toThrow(/TEST MODE blocked export destination/i)

    // 6. Vault activation, scan resume, and video playback outside testRoot must be blocked
    await expect(
      handlers.get(IPC_CHANNELS.VAULT_SET_ACTIVE)!(dummyEvent, { vaultPath: outsideDir })
    ).rejects.toThrow(/TEST MODE blocked vault folder/i)

    const resumeRes = (await handlers.get(IPC_CHANNELS.SCAN_RESUME_JOB)!(dummyEvent, {
      jobId: 7
    })) as { success: boolean; error?: string }
    expect(resumeRes.success).toBe(false)
    expect(resumeRes.error).toMatch(/TEST MODE blocked scan source folder/i)
    expect(mockCoordinator.resumeScan).not.toHaveBeenCalled()

    await expect(
      handlers.get(IPC_CHANNELS.MEDIA_PREPARE_VIDEO)!(dummyEvent, { locationId: 99 })
    ).rejects.toThrow(/TEST MODE blocked video playback/i)
    expect(mockVideoCoordinator.preparePlayback).not.toHaveBeenCalled()
  })
})
