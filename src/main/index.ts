import { app, BrowserWindow, dialog, protocol, safeStorage } from 'electron'
import { IPC_CHANNELS } from '../shared/contracts/channels'
import { releaseTextSession } from './services/semantic/text-embedder'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { resolveTestModeConfig, type TestModeConfig } from './test-mode'
import { registerIpcHandlers } from './ipc/handlers'
import { registerVideoDocVisualHandlers } from './ipc/video-doc-visual-handlers'
import { createSenderValidator } from './ipc/sender'
import { resolveAppLocation, secureWebContents } from './navigation'
import {
  focusExistingWindowOnSecondInstance,
  handleFatalStartupError,
  shouldShowStartupErrorDialog
} from './startup-lifecycle'
import { setupSecurityPolicies } from './security'
import { CatalogDatabase } from './services/catalog'
import { ScanJobCoordinator } from './services/jobs'
import { resolveAppInternalExcludedPaths } from './services/discovery/app-exclusions'
import { VaultImportCoordinator } from './services/vault'
import { ThumbnailCoordinator, ThumbnailPrepCoordinator } from './services/thumbnails'
import { SimilarityCoordinator } from './services/similarity'
import { AnnotationJournal } from './services/annotations'
import {
  attachAutoSemanticIndexScheduler,
  SemanticModelManager,
  SemanticIndexCoordinator,
  SemanticSearchCoordinator,
  APPROVED_DOWNLOAD_HOSTS
} from './services/semantic'
import {
  attachAutoMetadataExtractionScheduler,
  PhotoMetadataCoordinator
} from './services/metadata'
import { DocumentExtractionCoordinator } from './services/documents'
import { cleanupStagedDocumentCopies } from './services/documents/open-document'
import { attachAutoDocumentProcessingScheduler } from './services/documents/auto-document-scheduler'
import { DocumentClassificationCoordinator } from './services/documents/classification/coordinator'
import { DocumentGalleryPreviewCoordinator } from './services/documents/gallery-preview-coordinator'
import {
  APPROVED_OCR_DOWNLOAD_HOSTS,
  DocumentOcrCoordinator,
  OcrModelManager
} from './services/documents/ocr'
import {
  APPROVED_DOC_SEMANTIC_DOWNLOAD_HOSTS,
  DocSemanticModelManager,
  DocumentSearchCoordinator,
  DocumentSemanticCoordinator
} from './services/documents/semantic'
import { UnifiedSearchCoordinator } from './services/unified-search'
import { PhotoSearchCoordinator } from './services/search'
import { ExportCoordinator } from './services/export'
import { BackupCoordinator } from './services/backup/coordinator'
import { AutoBackupScheduler } from './services/backup/auto-backup-scheduler'
import { BackupOperationsCoordinator } from './services/backup/operations-coordinator'
import { drainRecoveredLibraryIndexWrites } from './ipc/backup-handlers'
import { BackupSelfTestCoordinator } from './services/backup/self-test-coordinator'
import { GoogleDriveAuthService } from './services/backup/google-drive-auth'
import {
  isSimulatedGoogleDriveFolderId,
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  SimulatedGoogleDriveService
} from './services/backup/simulated-google-drive'
import { RestoreIncompleteError } from './services/backup/errors'
import { inspectRestoredProfileStatus } from './services/backup/restore'
import { withProfileStartupCoordination } from './services/backup/catalog-recovery'
import { createElectronUpdaterAdapter, UpdateCoordinator } from './services/updater'
import { cpus, totalmem } from 'node:os'
import { AppWorkerBudget, computeHardwareResourceProfile } from './services/worker-budget'
import {
  globalBackupWorkerLimiter,
  globalFfmpegLimiter,
  globalSnapshotQueryLimiter
} from './services/subprocess-budget'
import {
  createMainStallTracker,
  setGlobalMainStallTracker
} from './services/observability/main-stall-tracker'
import {
  AutoVideoIndexScheduler,
  VideoFrameIdentityDetector,
  VideoMediaReconciler,
  VideoPlaybackCoordinator,
  VideoRecoveryService,
  VideoVisualIndexService
} from './services/video'
import { OnnxMediaWorkerClient } from './services/onnx'
import { DocumentVisualSearchCoordinator } from './services/documents/visual-search-coordinator'
import {
  PEOPLE_APPROVED_DOWNLOAD_HOSTS,
  PeopleModelManager,
  PeopleRecognitionCoordinator,
  PortraitCropService
} from './services/people'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pv-media',
    privileges: {
      standard: true,
      secure: true,
      corsEnabled: true,
      supportFetchAPI: false,
      stream: true
    }
  }
])

let testModeConfig: TestModeConfig = { enabled: false }
let testModeFatalError = false
try {
  const productionUserDataDir = join(app.getPath('appData'), 'personal-vault')
  testModeConfig = resolveTestModeConfig({
    argv: process.argv,
    env: process.env,
    resourcesPath: process.resourcesPath,
    productionUserDataDir,
    homeDir: app.getPath('home'),
    execPath: process.execPath,
    appName: app.getName()
  })
} catch (err) {
  testModeFatalError = true
  const detail = err instanceof Error ? err.message : String(err)
  console.error(`[TEST MODE FATAL] ${detail}`)
  if (
    process.env.PV_SUPPRESS_ERROR_DIALOG !== '1' &&
    shouldShowStartupErrorDialog({ env: process.env, argv: process.argv })
  ) {
    dialog.showErrorBox('Personal Vault TEST MODE — Configuration Error', detail)
  }
  app.exit(1)
}

if (testModeConfig.enabled) {
  process.env.PV_TEST_MODE = '1'
  process.env.PV_DISABLE_AUTO_UPDATE = '1'
  mkdirSync(testModeConfig.userDataDir, { recursive: true })
  app.setName(testModeConfig.appName)
  app.setPath('userData', testModeConfig.userDataDir)
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.personalvault.testmode')
  }
}

function getStartupLogPath(): string {
  return join(app.getPath('userData'), 'startup.log')
}

function redactStartupLogSecrets(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED_OAUTH_TOKEN]')
    .replace(/\b1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_REFRESH_TOKEN]')
    .replace(
      /(["']?(?:access_token|refresh_token|client_secret|recoverySecret|recoveryKey|recovery_key|id_token)["']?\s*[:=]\s*["']?)[^"',\s&]+/gi,
      '$1[REDACTED]'
    )
    .replace(/\b[A-Z0-9]{4}(?:-[A-Z0-9]{4}){3,}\b/gi, '[REDACTED_KEY]')
}

function logStartup(message: string): void {
  try {
    const logPath = getStartupLogPath()
    appendFileSync(
      logPath,
      `[${new Date().toISOString()}] [PID:${process.pid}] ${redactStartupLogSecrets(message)}\n`,
      'utf8'
    )
  } catch {
    // Ignore logging failure
  }
}

if (!testModeFatalError) {
  logStartup(
    `Process start: version=${app.getVersion()}, isPackaged=${app.isPackaged}, execPath=${process.execPath}, argv=${JSON.stringify(process.argv)}`
  )
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    const detail = redactStartupLogSecrets(
      err instanceof Error ? (err.stack ?? err.message) : String(err)
    )
    logStartup(`UNCAUGHT_EXCEPTION (${origin}): ${detail}`)
    if (process.env.PV_TEST_MODE === '1') {
      console.error(`[MAIN UNCAUGHT_EXCEPTION] (${origin}) ${detail}`)
    }
  })
  process.on('unhandledRejection', (reason) => {
    const detail = redactStartupLogSecrets(
      reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
    )
    logStartup(`UNHANDLED_REJECTION: ${detail}`)
    if (process.env.PV_TEST_MODE === '1') {
      console.error(`[MAIN UNHANDLED_REJECTION] ${detail}`)
    }
  })
  app.on('child-process-gone', (_event, details) => {
    logStartup(
      `CHILD_PROCESS_GONE: type=${details.type} name=${details.name ?? ''} reason=${details.reason} exitCode=${details.exitCode}`
    )
  })
}

const documentPath = join(__dirname, '../renderer/index.html')

// The development URL is honoured only for unpackaged runs; see resolveAppLocation.
const location = resolveAppLocation({
  isPackaged: app.isPackaged,
  rendererUrl: process.env['ELECTRON_RENDERER_URL'],
  documentPath
})

logStartup(`Location resolved: kind=${location.kind}, details=${JSON.stringify(location)}`)

let mainWindow: BrowserWindow | null = null
let catalog: CatalogDatabase | null = null
let coordinator: ScanJobCoordinator | null = null
let vaultCoordinator: VaultImportCoordinator | null = null
let thumbnailCoordinator: ThumbnailCoordinator | null = null
let thumbnailPrepCoordinator: ThumbnailPrepCoordinator | null = null
let disposeScanThumbPrep: (() => void) | null = null
let disposeImportThumbPrep: (() => void) | null = null
let similarityCoordinator: SimilarityCoordinator | null = null
let semanticModelManager: SemanticModelManager | null = null
let semanticIndexCoordinator: SemanticIndexCoordinator | null = null
let semanticSearchCoordinator: SemanticSearchCoordinator | null = null
let photoMetadataCoordinator: PhotoMetadataCoordinator | null = null
let disposeAutoMetadataScheduler: (() => void) | null = null
let disposeAutoSemanticScheduler: (() => void) | null = null
let disposeAutoDocumentScheduler: (() => void) | null = null
let documentExtractionCoordinator: DocumentExtractionCoordinator | null = null
let ocrModelManager: OcrModelManager | null = null
let documentOcrCoordinator: DocumentOcrCoordinator | null = null
let docSemanticModelManager: DocSemanticModelManager | null = null
let docSemanticCoordinator: DocumentSemanticCoordinator | null = null
let docSearchCoordinator: DocumentSearchCoordinator | null = null
let unifiedSearchCoordinator: UnifiedSearchCoordinator | null = null
let photoSearchCoordinator: PhotoSearchCoordinator | null = null
let documentClassificationCoordinator: DocumentClassificationCoordinator | null = null
let documentGalleryPreviewCoordinator: DocumentGalleryPreviewCoordinator | null = null
let exportCoordinator: ExportCoordinator | null = null
let backupCoordinator: BackupCoordinator | null = null
let autoBackupScheduler: AutoBackupScheduler | null = null
let backupOperationsCoordinator: BackupOperationsCoordinator | null = null
let annotationJournal: AnnotationJournal | null = null
let backupSelfTestCoordinator: BackupSelfTestCoordinator | null = null
let updateCoordinator: UpdateCoordinator | null = null
let simulatedGoogleDrive: SimulatedGoogleDriveService | undefined = undefined
let videoPlaybackCoordinator: VideoPlaybackCoordinator | null = null
let onnxMediaWorkerClient: OnnxMediaWorkerClient | null = null
let videoRecoveryService: VideoRecoveryService | null = null
let videoVisualIndexService: VideoVisualIndexService | null = null
let videoFrameIdentityDetector: VideoFrameIdentityDetector | null = null
let autoVideoIndexScheduler: AutoVideoIndexScheduler | null = null
let docVisualSearchCoordinator: DocumentVisualSearchCoordinator | null = null
let videoMediaReconciler: VideoMediaReconciler | null = null
let disposeScanVideoReconcile: (() => void) | null = null
let portraitCropService: PortraitCropService | null = null
let peopleModelManager: PeopleModelManager | null = null
let peopleRecognitionCoordinator: PeopleRecognitionCoordinator | null = null
let disposeScanPeopleAuto: (() => void) | null = null
let disposeImportPeopleAuto: (() => void) | null = null
let disposeSemanticVideoAuto: (() => void) | null = null
let disposePeopleVideoAuto: (() => void) | null = null
let activeAppWorkerBudget: AppWorkerBudget | null = null

function createWindow(): BrowserWindow {
  logStartup('createWindow: initializing BrowserWindow')
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    title: testModeConfig.enabled ? 'Personal Vault TEST — People & Pets' : 'Personal Vault',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !app.isPackaged
    }
  })

  secureWebContents(window.webContents, location)

  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    logStartup(
      `webContents did-fail-load: code=${errorCode} desc=${errorDescription} url=${validatedURL}`
    )
  })

  window.webContents.on('render-process-gone', (_event, details) => {
    logStartup(
      `webContents render-process-gone: reason=${details.reason} exitCode=${details.exitCode}`
    )
  })

  window.on('ready-to-show', () => {
    logStartup('window ready-to-show fired -> calling show() and focus()')
    window.show()
    window.focus()
  })

  // Fallback to ensure the desktop window is visibly displayed and focused
  setTimeout(() => {
    if (!window.isDestroyed() && !window.isVisible()) {
      logStartup('window fallback timeout: window not visible, calling show() and focus()')
      window.show()
      window.focus()
    }
  }, 1000)

  window.on('show', () => {
    logStartup(
      `window show event: isVisible=${window.isVisible()} isMinimized=${window.isMinimized()}`
    )
  })

  window.on('closed', () => {
    logStartup('window closed event fired')
    if (mainWindow === window) mainWindow = null
  })

  if (location.kind === 'dev') {
    logStartup(`Loading dev URL: ${location.origin}`)
    void window.loadURL(location.origin)
  } else {
    logStartup(`Loading file: ${location.documentPath}`)
    void window.loadFile(location.documentPath)
  }

  mainWindow = window
  return window
}

// Ensure a single instance of Personal Vault per user-data directory.
if (testModeFatalError) {
  // Handled by fail-closed TEST MODE startup abort above.
} else if (!app.requestSingleInstanceLock()) {
  logStartup('Failed to acquire single instance lock -> calling app.quit()')
  app.quit()
} else {
  logStartup('Acquired single instance lock successfully')
  let isQuitting = false
  let shutdownPromise: Promise<void> | null = null

  const shutdownServicesForQuit = async (options?: {
    skipUpdaterShutdown?: boolean
  }): Promise<void> => {
    if (shutdownPromise) {
      await shutdownPromise
      return
    }
    shutdownPromise = (async () => {
      try {
        if (activeAppWorkerBudget) {
          logStartup('draining app worker budget')
          activeAppWorkerBudget.drain('Application shutting down')
          logStartup('app worker budget drained')
        }
        const killedFfmpeg = globalFfmpegLimiter.shutdown()
        globalSnapshotQueryLimiter.drainAll('Application shutting down')
        globalBackupWorkerLimiter.drainAll('Application shutting down')
        if (killedFfmpeg > 0) {
          logStartup(`killed ${killedFfmpeg} live FFmpeg subprocess(es) during shutdown`)
        }
        if (updateCoordinator && !options?.skipUpdaterShutdown) {
          logStartup('shutting down update coordinator')
          updateCoordinator.shutdown()
          logStartup('update coordinator shutdown done')
        }
        if (coordinator) {
          logStartup('shutting down coordinator')
          await coordinator.shutdown()
          logStartup('coordinator shutdown done')
        }
        if (vaultCoordinator) {
          logStartup('shutting down vault coordinator')
          await vaultCoordinator.shutdown()
          logStartup('vault coordinator shutdown done')
        }
        if (disposeAutoMetadataScheduler) {
          disposeAutoMetadataScheduler()
          disposeAutoMetadataScheduler = null
        }
        if (disposeAutoSemanticScheduler) {
          disposeAutoSemanticScheduler()
          disposeAutoSemanticScheduler = null
        }
        if (disposeAutoDocumentScheduler) {
          disposeAutoDocumentScheduler()
          disposeAutoDocumentScheduler = null
        }
        if (disposeScanThumbPrep) {
          disposeScanThumbPrep()
          disposeScanThumbPrep = null
        }
        if (disposeImportThumbPrep) {
          disposeImportThumbPrep()
          disposeImportThumbPrep = null
        }
        if (disposeScanVideoReconcile) {
          disposeScanVideoReconcile()
          disposeScanVideoReconcile = null
        }
        if (disposeScanPeopleAuto) {
          disposeScanPeopleAuto()
          disposeScanPeopleAuto = null
        }
        if (disposeImportPeopleAuto) {
          disposeImportPeopleAuto()
          disposeImportPeopleAuto = null
        }
        if (disposeSemanticVideoAuto) {
          disposeSemanticVideoAuto()
          disposeSemanticVideoAuto = null
        }
        if (disposePeopleVideoAuto) {
          disposePeopleVideoAuto()
          disposePeopleVideoAuto = null
        }
        if (peopleRecognitionCoordinator) {
          logStartup('shutting down people recognition coordinator')
          await peopleRecognitionCoordinator.shutdown()
          logStartup('people recognition coordinator shutdown done')
        }
        if (peopleModelManager) {
          logStartup('shutting down people model manager')
          peopleModelManager.shutdown()
          logStartup('people model manager shutdown done')
        }
        if (videoMediaReconciler) {
          logStartup('shutting down video media reconciler')
          await videoMediaReconciler.shutdown()
          logStartup('video media reconciler shutdown done')
        }
        if (autoVideoIndexScheduler) {
          await autoVideoIndexScheduler.shutdown()
        }
        if (videoRecoveryService) {
          videoRecoveryService.shutdown()
        }
        if (videoVisualIndexService) {
          await videoVisualIndexService.dispose()
        }
        if (videoFrameIdentityDetector) {
          await videoFrameIdentityDetector.dispose()
          videoFrameIdentityDetector = null
        }
        if (docVisualSearchCoordinator) {
          await docVisualSearchCoordinator.dispose()
        }
        if (onnxMediaWorkerClient) {
          await onnxMediaWorkerClient.shutdown()
          onnxMediaWorkerClient = null
        }
        await releaseTextSession().catch(() => undefined)
        if (videoPlaybackCoordinator) {
          logStartup('shutting down video playback coordinator')
          await videoPlaybackCoordinator.shutdown()
          logStartup('video playback coordinator shutdown done')
        }
        if (thumbnailPrepCoordinator) {
          logStartup('shutting down thumbnail prep coordinator')
          await thumbnailPrepCoordinator.shutdown()
          logStartup('thumbnail prep coordinator shutdown done')
        }
        if (photoMetadataCoordinator) {
          logStartup('shutting down photo metadata coordinator')
          await photoMetadataCoordinator.shutdown()
          logStartup('photo metadata coordinator shutdown done')
        }
        if (semanticIndexCoordinator) {
          logStartup('shutting down semantic index coordinator')
          await semanticIndexCoordinator.shutdown()
          logStartup('semantic index coordinator shutdown done')
        }
        if (unifiedSearchCoordinator) {
          logStartup('shutting down unified search coordinator')
          await unifiedSearchCoordinator.shutdown()
          logStartup('unified search coordinator shutdown done')
        }
        if (semanticSearchCoordinator) {
          logStartup('shutting down semantic search coordinator')
          await semanticSearchCoordinator.shutdown()
          logStartup('semantic search coordinator shutdown done')
        }
        if (similarityCoordinator) {
          logStartup('shutting down similarity coordinator')
          await similarityCoordinator.shutdown()
          logStartup('similarity coordinator shutdown done')
        }
        if (thumbnailCoordinator) {
          logStartup('shutting down thumbnail coordinator')
          await thumbnailCoordinator.shutdown()
          logStartup('thumbnail coordinator shutdown done')
        }
        if (documentExtractionCoordinator) {
          logStartup('shutting down document extraction coordinator')
          await documentExtractionCoordinator.shutdown()
          logStartup('document extraction coordinator shutdown done')
        }
        if (documentOcrCoordinator) {
          logStartup('shutting down document OCR coordinator')
          await documentOcrCoordinator.shutdown()
          logStartup('document OCR coordinator shutdown done')
        }
        if (ocrModelManager) {
          logStartup('shutting down OCR model manager')
          await ocrModelManager.shutdown()
          logStartup('OCR model manager shutdown done')
        }
        if (docSearchCoordinator) {
          logStartup('shutting down doc search coordinator')
          await docSearchCoordinator.shutdown()
          logStartup('doc search coordinator shutdown done')
        }
        if (docSemanticCoordinator) {
          logStartup('shutting down doc semantic coordinator')
          await docSemanticCoordinator.shutdown()
          logStartup('doc semantic coordinator shutdown done')
        }
        if (documentClassificationCoordinator) {
          logStartup('shutting down document classification coordinator')
          await documentClassificationCoordinator.shutdown()
          logStartup('document classification coordinator shutdown done')
        }
        if (documentGalleryPreviewCoordinator) {
          logStartup('shutting down document gallery preview coordinator')
          await documentGalleryPreviewCoordinator.shutdown()
          logStartup('document gallery preview coordinator shutdown done')
        }
        if (exportCoordinator) {
          logStartup('shutting down export coordinator')
          await exportCoordinator.shutdown()
          logStartup('export coordinator shutdown done')
        }
        if (backupOperationsCoordinator) {
          logStartup('shutting down backup operations coordinator')
          await backupOperationsCoordinator.shutdown()
          logStartup('backup operations coordinator shutdown done')
        }
        if (backupSelfTestCoordinator) {
          logStartup('shutting down backup self-test coordinator')
          await backupSelfTestCoordinator.shutdown()
          logStartup('backup self-test coordinator shutdown done')
        }
        if (autoBackupScheduler) {
          logStartup('shutting down auto backup scheduler')
          autoBackupScheduler.shutdown()
          autoBackupScheduler = null
          logStartup('auto backup scheduler shutdown done')
        }
        if (backupCoordinator) {
          logStartup('shutting down backup coordinator')
          await backupCoordinator.shutdown()
          logStartup('backup coordinator shutdown done')
        }
        if (annotationJournal) {
          logStartup('draining annotation journal writes')
          await annotationJournal.drainPendingWrites()
          logStartup('annotation journal writes drained')
        }
        logStartup('draining recovered library index writes')
        await drainRecoveredLibraryIndexWrites()
        logStartup('recovered library index writes drained')
      } finally {
        if (simulatedGoogleDrive) {
          try {
            simulatedGoogleDrive.flushState()
          } catch (err) {
            logStartup(
              `failed to flush simulated Google Drive state: ${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
        if (catalog && !catalog.isClosed()) {
          logStartup('closing catalog')
          catalog.close()
          logStartup('catalog closed')
        }
      }
    })()
    await shutdownPromise
  }

  app.on('second-instance', () => {
    focusExistingWindowOnSecondInstance(mainWindow, logStartup)
  })

  void app
    .whenReady()
    .then(async () => {
      logStartup('app.whenReady resolved')
      setupSecurityPolicies(location)
      logStartup('setupSecurityPolicies completed')

      const userDataDir = app.getPath('userData')
      const openedCatalog = await withProfileStartupCoordination(userDataDir, async () => {
        const restoreStatus = inspectRestoredProfileStatus(userDataDir)
        if (restoreStatus.status === 'interrupted' || restoreStatus.status === 'corrupt') {
          throw new RestoreIncompleteError(
            `Refusing startup: restored profile at "${userDataDir}" is ${restoreStatus.status}${restoreStatus.reason ? ` (${restoreStatus.reason})` : ''}`
          )
        }
        const catalogPath = join(userDataDir, 'vault-catalog.db')
        logStartup(`Opening catalog at ${catalogPath}`)
        const db = CatalogDatabase.open({ catalogPath })
        catalog = db
        logStartup('CatalogDatabase.open completed')

        if (testModeConfig.enabled) {
          for (const sourceRoot of db.getAllSourceRoots()) {
            testModeConfig.assertPathAllowed(sourceRoot, 'persisted source folder')
          }
          for (const scanJob of db.getResumableScanJobs()) {
            for (const root of scanJob.roots) {
              testModeConfig.assertPathAllowed(root, 'persisted scan job folder')
            }
          }
          for (const vault of db.getAllVaults()) {
            testModeConfig.assertPathAllowed(vault.vaultPath, 'persisted vault folder')
          }
          for (const dest of db.getBackupRepository().listDestinations({ enabledOnly: false })) {
            if (dest.kind === 'google_drive') {
              if (!isSimulatedGoogleDriveFolderId(dest.targetPath)) {
                throw new Error(
                  'TEST MODE refuses catalog containing a real Google Drive backup destination.'
                )
              }
              continue
            }
            if (dest.targetPath) {
              testModeConfig.assertPathAllowed(dest.targetPath, 'persisted backup destination')
            }
          }
        }

        const annotationsDir = join(app.getPath('userData'), 'annotations')
        const journal = new AnnotationJournal({
          storageDir: annotationsDir,
          sourceRoots: () => (catalog ? catalog.getAllSourceRoots() : []),
          vaultPath: () => (catalog ? (catalog.getActiveVault()?.vaultPath ?? null) : null)
        })
        await journal.initialize()
        logStartup('journal.initialize completed')
        annotationJournal = journal

        db.setJournal(journal)
        logStartup('catalog.setJournal completed with startup reconciliation')
        return db
      })
      catalog = openedCatalog

      coordinator = new ScanJobCoordinator({
        catalog,
        getExcludedPaths: () =>
          resolveAppInternalExcludedPaths({
            userDataDir: app.getPath('userData'),
            appPath: app.getAppPath(),
            execPath: process.execPath,
            resourcesPath: process.resourcesPath,
            testModeConfig,
            activeVaultPath:
              catalog && !catalog.isClosed() ? (catalog.getActiveVault()?.vaultPath ?? null) : null,
            backupDestinations:
              catalog && !catalog.isClosed()
                ? catalog
                    .getBackupRepository()
                    .listDestinations({ enabledOnly: false })
                    .map((d) => d.targetPath)
                    .filter((p): p is string => typeof p === 'string' && p.length > 0)
                : []
          })
      })
      await coordinator.initialize()
      logStartup('coordinator.initialize completed')

      vaultCoordinator = new VaultImportCoordinator({ catalog })
      await vaultCoordinator.initialize()
      logStartup('vaultCoordinator.initialize completed')

      const resourceProfile = computeHardwareResourceProfile({
        cpuCount: cpus().length,
        totalMemoryMB: Math.round(totalmem() / (1024 * 1024)),
        env: process.env
      })
      globalFfmpegLimiter.setMaxConcurrent(resourceProfile.maxConcurrentFfmpeg)
      const appWorkerBudget = new AppWorkerBudget({
        maxLiveWorkers: resourceProfile.maxLiveWorkers,
        reserveInteractiveAtTwo: resourceProfile.reserveInteractiveAtTwo
      })
      activeAppWorkerBudget = appWorkerBudget
      logStartup(`hardware resource profile: ${JSON.stringify(resourceProfile)}`)
      let releasingExternalIdle = false
      const tryReleaseExternalIdleWorker = async (
        exclude?: 'thumbnail' | 'semantic-search' | 'doc-search'
      ): Promise<boolean> => {
        if (releasingExternalIdle) return false
        releasingExternalIdle = true
        try {
          if ((await documentGalleryPreviewCoordinator?.releaseIdleWorker()) ?? false) {
            return true
          }
          if ((await docSemanticCoordinator?.releaseIdleWorker()) ?? false) {
            return true
          }
          if ((await documentClassificationCoordinator?.releaseIdleWorker()) ?? false) {
            return true
          }
          if ((await documentOcrCoordinator?.tryReleaseIdleWorker()) ?? false) {
            return true
          }
          if ((await peopleRecognitionCoordinator?.releaseIdleWorker()) ?? false) {
            return true
          }
          if ((await onnxMediaWorkerClient?.releaseIdleWorker()) ?? false) {
            return true
          }
          if (
            exclude !== 'thumbnail' &&
            ((await thumbnailCoordinator?.releaseOneIdleWorker()) ?? false)
          ) {
            return true
          }
          if (
            exclude !== 'doc-search' &&
            ((await docSearchCoordinator?.releaseIdleWorker()) ?? false)
          ) {
            return true
          }
          if (
            exclude !== 'semantic-search' &&
            ((await semanticSearchCoordinator?.releaseIdleWorker()) ?? false)
          ) {
            return true
          }
          return false
        } finally {
          releasingExternalIdle = false
        }
      }
      const cacheDir = join(app.getPath('userData'), 'thumbnails')
      thumbnailCoordinator = new ThumbnailCoordinator({
        cacheDir,
        approvedRoots: () => (catalog ? catalog.getAllSourceRoots() : []),
        vaultPath: () => (catalog ? (catalog.getActiveVault()?.vaultPath ?? null) : null),
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker('thumbnail'),
        idleWorkerTimeoutMs: resourceProfile.workerIdleMs
      })
      await thumbnailCoordinator.initialize()
      logStartup('thumbnailCoordinator initialized')

      similarityCoordinator = new SimilarityCoordinator({
        catalog,
        thumbnailCoordinator
      })
      await similarityCoordinator.initialize()
      logStartup('similarityCoordinator initialized')

      const allowTestEnvOverrides = !app.isPackaged || testModeConfig.enabled
      const modelsRootDir = join(app.getPath('userData'), 'semantic-models')
      const allowLoopbackForTests =
        allowTestEnvOverrides && process.env.PV_ALLOW_LOOPBACK_MODEL_URL === '1'
      const customDownloadBaseUrl =
        allowLoopbackForTests && process.env.PV_SEMANTIC_DOWNLOAD_BASE_URL
          ? process.env.PV_SEMANTIC_DOWNLOAD_BASE_URL
          : undefined
      const allowedHosts = allowLoopbackForTests
        ? [...APPROVED_DOWNLOAD_HOSTS, '127.0.0.1', 'localhost']
        : APPROVED_DOWNLOAD_HOSTS

      semanticModelManager = new SemanticModelManager({
        modelsRootDir,
        getApprovedRoots: () => (catalog ? catalog.getAllSourceRoots() : []),
        getVaultRoot: () => (catalog ? (catalog.getActiveVault()?.vaultPath ?? null) : null),
        baseDownloadUrl: customDownloadBaseUrl,
        allowedHosts,
        allowLoopbackHttpForTests: allowLoopbackForTests,
        verifyDirectoryOffMain: (dirPath, specs) =>
          thumbnailCoordinator!.verifyModelDirectory(dirPath, specs)
      })
      await semanticModelManager.initialize()
      logStartup('semanticModelManager initialized')

      semanticIndexCoordinator = new SemanticIndexCoordinator({
        catalog,
        modelManager: semanticModelManager,
        thumbnailCoordinator,
        shouldYieldToInteractiveSearch: () => semanticSearchCoordinator?.hasActiveSearch() ?? false
      })
      semanticIndexCoordinator.initialize()
      logStartup('semanticIndexCoordinator initialized')

      photoMetadataCoordinator = new PhotoMetadataCoordinator({
        catalog,
        thumbnailCoordinator
      })
      photoMetadataCoordinator.initialize()
      logStartup('photoMetadataCoordinator initialized')

      const attachedMetaScheduler = attachAutoMetadataExtractionScheduler({
        scanCoordinator: coordinator,
        vaultImportCoordinator: vaultCoordinator,
        photoMetadataCoordinator,
        isCatalogClosed: () => !catalog || catalog.isClosed(),
        isDisabled: () => process.env.PV_DISABLE_AUTO_METADATA === '1',
        log: logStartup
      })
      disposeAutoMetadataScheduler = attachedMetaScheduler.dispose
      attachedMetaScheduler.scheduler.initialize()

      const attachedSemanticScheduler = attachAutoSemanticIndexScheduler({
        catalog,
        scanCoordinator: coordinator,
        vaultImportCoordinator: vaultCoordinator,
        semanticIndexCoordinator,
        semanticModelManager,
        isCatalogClosed: () => !catalog || catalog.isClosed(),
        isDisabled: () => process.env.PV_DISABLE_AUTO_SEMANTIC_INDEX === '1',
        log: logStartup
      })
      disposeAutoSemanticScheduler = attachedSemanticScheduler.dispose
      attachedSemanticScheduler.scheduler.initialize()

      thumbnailPrepCoordinator = new ThumbnailPrepCoordinator({
        catalog,
        thumbnailCoordinator,
        shouldYieldToInteractiveSearch: () => semanticSearchCoordinator?.hasActiveSearch() ?? false,
        log: logStartup
      })
      disposeScanThumbPrep = coordinator.onProgress((progress) => {
        thumbnailPrepCoordinator?.onScanProgress(progress)
      })
      disposeImportThumbPrep = vaultCoordinator.onProgress((progress) => {
        thumbnailPrepCoordinator?.onVaultImportProgress(progress)
      })
      thumbnailPrepCoordinator.initialize()
      logStartup('thumbnailPrepCoordinator initialized')

      semanticSearchCoordinator = new SemanticSearchCoordinator({
        catalog,
        modelManager: semanticModelManager,
        thumbnailCoordinator,
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker('semantic-search')
      })
      logStartup('semanticSearchCoordinator initialized')

      documentExtractionCoordinator = new DocumentExtractionCoordinator({
        catalog,
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker()
      })
      documentExtractionCoordinator.initialize()
      logStartup('documentExtractionCoordinator initialized')

      const ocrModelsRootDir = join(app.getPath('userData'), 'models', 'ocr')
      const customOcrDownloadBaseUrl = allowTestEnvOverrides
        ? process.env.PV_TEST_OCR_MODEL_BASE_URL
        : undefined
      const allowOcrLoopbackForTests =
        allowTestEnvOverrides &&
        customOcrDownloadBaseUrl &&
        /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(customOcrDownloadBaseUrl)
          ? true
          : false
      const ocrAllowedHosts = allowOcrLoopbackForTests
        ? [...APPROVED_OCR_DOWNLOAD_HOSTS, '127.0.0.1', 'localhost']
        : APPROVED_OCR_DOWNLOAD_HOSTS

      ocrModelManager = new OcrModelManager({
        modelsRootDir: ocrModelsRootDir,
        getApprovedRoots: () => (catalog ? catalog.getAllSourceRoots() : []),
        getVaultRoot: () => (catalog ? (catalog.getActiveVault()?.vaultPath ?? null) : null),
        baseDownloadUrl: customOcrDownloadBaseUrl,
        allowedHosts: ocrAllowedHosts,
        allowLoopbackHttpForTests: allowOcrLoopbackForTests,
        verifyDirectoryOffMain: (dirPath, specs) =>
          thumbnailCoordinator!.verifyModelDirectory(dirPath, specs)
      })
      await ocrModelManager.initialize()
      logStartup('ocrModelManager initialized')

      documentOcrCoordinator = new DocumentOcrCoordinator({
        catalog,
        modelManager: ocrModelManager,
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker(),
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged
      })
      documentOcrCoordinator.initialize()
      logStartup('documentOcrCoordinator initialized')

      const docSemanticModelsRootDir = join(app.getPath('userData'), 'models', 'doc-semantic')
      const customDocModelBaseUrl = allowTestEnvOverrides
        ? process.env.PV_TEST_DOC_MODEL_BASE_URL || undefined
        : undefined
      docSemanticModelManager = new DocSemanticModelManager({
        modelsRootDir: docSemanticModelsRootDir,
        getApprovedRoots: () => (catalog ? catalog.getAllSourceRoots() : []),
        getVaultRoot: () => (catalog ? (catalog.getActiveVault()?.vaultPath ?? null) : null),
        baseDownloadUrl: customDocModelBaseUrl,
        allowedHosts: customDocModelBaseUrl
          ? ['127.0.0.1', 'localhost', ...APPROVED_DOC_SEMANTIC_DOWNLOAD_HOSTS]
          : undefined,
        allowLoopbackHttpForTests: Boolean(customDocModelBaseUrl),
        verifyDirectoryOffMain: (dirPath, specs) =>
          thumbnailCoordinator!.verifyModelDirectory(dirPath, specs)
      })
      await docSemanticModelManager.initialize()
      logStartup('docSemanticModelManager initialized')

      docSemanticCoordinator = new DocumentSemanticCoordinator({
        catalog,
        modelManager: docSemanticModelManager,
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker(),
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged
      })
      docSemanticCoordinator.initialize()
      logStartup('docSemanticCoordinator initialized')

      const attachedDocScheduler = attachAutoDocumentProcessingScheduler({
        scanCoordinator: coordinator,
        extractionCoordinator: documentExtractionCoordinator,
        ocrCoordinator: documentOcrCoordinator,
        ocrModelManager,
        semanticCoordinator: docSemanticCoordinator,
        semanticModelManager: docSemanticModelManager,
        isCatalogClosed: () => !catalog || catalog.isClosed(),
        isDisabled: () => process.env.PV_DISABLE_AUTO_DOCUMENT_PROCESSING === '1',
        shouldYield: () =>
          Boolean(thumbnailCoordinator?.hasInteractiveWorkPending()) ||
          Boolean(semanticSearchCoordinator?.hasActiveSearch()),
        log: logStartup
      })
      disposeAutoDocumentScheduler = attachedDocScheduler.dispose
      logStartup('autoDocumentProcessingScheduler attached')

      docSearchCoordinator = new DocumentSearchCoordinator({
        catalog,
        modelManager: docSemanticModelManager,
        indexCoordinator: docSemanticCoordinator,
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker('doc-search'),
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged
      })
      logStartup('docSearchCoordinator initialized')

      unifiedSearchCoordinator = new UnifiedSearchCoordinator({
        semanticSearchCoordinator,
        docSearchCoordinator
      })
      logStartup('unifiedSearchCoordinator initialized')

      photoSearchCoordinator = new PhotoSearchCoordinator({
        catalog,
        unifiedSearchCoordinator,
        semanticModelManager,
        photoMetadataCoordinator
      })
      logStartup('photoSearchCoordinator initialized')

      documentClassificationCoordinator = new DocumentClassificationCoordinator({
        catalog,
        maxAppLiveWorkers: 3,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker(),
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged
      })
      logStartup('documentClassificationCoordinator initialized')

      documentGalleryPreviewCoordinator = new DocumentGalleryPreviewCoordinator({
        catalog,
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker(),
        idleWorkerTimeoutMs: resourceProfile.workerIdleMs
      })
      logStartup('documentGalleryPreviewCoordinator initialized')

      exportCoordinator = new ExportCoordinator({
        catalog,
        userDataDir,
        appVersion: app.getVersion()
      })
      const recoveredExportJobs = exportCoordinator.initialize()
      logStartup(`exportCoordinator initialized (recovered=${recoveredExportJobs})`)

      const activeSimulatedDrive = testModeConfig.enabled
        ? new SimulatedGoogleDriveService({ testModeConfig })
        : undefined
      simulatedGoogleDrive = activeSimulatedDrive
      const googleDriveAuth = testModeConfig.enabled
        ? undefined
        : new GoogleDriveAuthService({
            tokenFilePath: join(userDataDir, 'google-drive-auth.enc'),
            safeStorage
          })

      backupCoordinator = new BackupCoordinator({
        catalog,
        userDataDir,
        appVersion: app.getVersion(),
        vaultImportCoordinator: vaultCoordinator,
        appPath: app.getAppPath(),
        isPackaged: app.isPackaged,
        googleDrive: activeSimulatedDrive
          ? {
              getAccessToken: () => activeSimulatedDrive.getAccessToken(),
              fetchFn: activeSimulatedDrive.createFetch(),
              apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
              uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
              retryDelaysMs: [0],
              isAvailable: () => activeSimulatedDrive.getStatus().status === 'connected'
            }
          : googleDriveAuth
            ? {
                getAccessToken: () => googleDriveAuth.getAccessToken(),
                forceRefreshAccessToken: () =>
                  googleDriveAuth.getAccessToken({ forceRefresh: true }),
                onAuthExpired: (reason) => googleDriveAuth.markAuthorizationExpired(reason),
                isAvailable: () => googleDriveAuth.getStatus().status === 'connected'
              }
            : undefined
      })
      const backupInit = backupCoordinator.initialize()
      // Strictly opt-in per destination (empty set by default: zero unrequested auto backups).
      const enabledAutoBackupDestinationIds = new Set<string>()
      const activeBackupCoordForScheduler = backupCoordinator
      autoBackupScheduler = new AutoBackupScheduler({
        isDestinationEnabled: (destinationId) => enabledAutoBackupDestinationIds.has(destinationId),
        listDestinationStatuses: () => activeBackupCoordForScheduler.getDestinationStatusesAsync(),
        hasUnprotectedChanges: (destinationId) => {
          const dest = activeBackupCoordForScheduler.getDestination(destinationId)
          if (!dest || !dest.isEnabled) return false
          if (!dest.lastVerifiedSnapshotId || !dest.lastVerifiedFingerprint) return true
          return (
            dest.lastVerifiedFingerprint !==
            activeBackupCoordForScheduler.computeCurrentLibraryFingerprint()
          )
        },
        canStartBackup: (destinationId) => {
          const dest = activeBackupCoordForScheduler.getDestination(destinationId)
          if (!dest || !dest.isEnabled) return { ok: false, reason: 'disabled' }
          if (activeBackupCoordForScheduler.getActiveBackupJob())
            return { ok: false, reason: 'busy' }
          if (dest.encryptionMode === 'aes-256-gcm-v1')
            return { ok: false, reason: 'waiting_for_key' }
          return { ok: true }
        },
        startBackup: async (destinationId) => {
          const job = await activeBackupCoordForScheduler.startBackup(destinationId)
          return { status: job.status, errorCode: job.errorCode }
        },
        isBackupActive: (destinationId) => {
          const active = activeBackupCoordForScheduler.getActiveBackupJob()
          return Boolean(active && active.destinationId === destinationId)
        },
        log: logStartup
      })
      const activeSchedulerForProgress = autoBackupScheduler
      activeBackupCoordForScheduler.onProgress((job) => {
        if (
          job.status === 'completed' ||
          job.status === 'cancelled' ||
          job.status === 'failed' ||
          job.status === 'abandoned'
        ) {
          activeSchedulerForProgress.notifyBackupFinished(job.destinationId)
        }
      })
      backupOperationsCoordinator = new BackupOperationsCoordinator()
      logStartup(
        `backupCoordinator initialized (interrupted=${backupInit.interruptedCount}, cleanedStaging=${backupInit.cleanedStagingDirs.length})`
      )
      backupSelfTestCoordinator = new BackupSelfTestCoordinator({
        isConflictingBackupActive: (expectedRepositoryId) => {
          const active = backupCoordinator?.getActiveBackupJob() ?? null
          if (!active) return false
          if (!expectedRepositoryId) return true
          return (
            !active.repositoryId ||
            active.repositoryId.toLowerCase() === expectedRepositoryId.toLowerCase()
          )
        }
      })
      const orphanSelfTestSweep = backupSelfTestCoordinator.initialize(userDataDir)
      if (orphanSelfTestSweep.removed.length > 0 || orphanSelfTestSweep.skipped.length > 0) {
        logStartup(
          `backupSelfTestCoordinator sweep (removed=${orphanSelfTestSweep.removed.length}, skipped=${orphanSelfTestSweep.skipped.length})`
        )
      }
      const activeBackupSelfTestCoordinator = backupSelfTestCoordinator

      const activeVaultCoordinator = vaultCoordinator
      const activeBackupCoordinator = backupCoordinator
      const activeBackupOperationsCoordinator = backupOperationsCoordinator
      const activeExportCoordinator = exportCoordinator
      const activeAnnotationJournal = annotationJournal
      videoPlaybackCoordinator = new VideoPlaybackCoordinator({
        catalog,
        userDataDir,
        log: logStartup
      })
      protocol.handle('pv-media', (request) => {
        if (!videoPlaybackCoordinator) {
          return new Response('Video service unavailable', { status: 503 })
        }
        return videoPlaybackCoordinator.handleProtocolRequest(request)
      })
      videoMediaReconciler = new VideoMediaReconciler({
        catalog,
        onLibraryUpdated: (reclassifiedCount) => {
          const win = mainWindow
          if (win && !win.isDestroyed()) {
            win.webContents.send(IPC_CHANNELS.MEDIA_LIBRARY_UPDATED_EVENT, { reclassifiedCount })
          }
        },
        log: logStartup
      })
      disposeScanVideoReconcile = coordinator.onProgress((progress) => {
        if (progress.status === 'completed') {
          videoMediaReconciler?.triggerReconciliation()
          if (process.env.PV_DISABLE_AUTO_VIDEO_INDEX !== '1') {
            autoVideoIndexScheduler?.schedule(5_000)
          }
        }
      })
      videoMediaReconciler.initialize()
      logStartup('videoPlaybackCoordinator & videoMediaReconciler initialized')

      portraitCropService = new PortraitCropService({
        cacheDir: join(userDataDir, 'people-portraits'),
        catalog,
        assertPathAllowed: testModeConfig.enabled
          ? (targetPath, purpose) => testModeConfig.assertPathAllowed(targetPath, purpose)
          : undefined
      })
      logStartup('portraitCropService initialized')

      const peopleModelsDir = join(userDataDir, 'people-models')
      const customPeopleModelUrl =
        allowLoopbackForTests && process.env.PV_PEOPLE_MODEL_BASE_URL
          ? process.env.PV_PEOPLE_MODEL_BASE_URL
          : undefined
      const peopleAllowedHosts = allowLoopbackForTests
        ? [...PEOPLE_APPROVED_DOWNLOAD_HOSTS, '127.0.0.1', 'localhost']
        : PEOPLE_APPROVED_DOWNLOAD_HOSTS

      peopleModelManager = new PeopleModelManager({
        modelsRootDir: peopleModelsDir,
        settingsPath: join(userDataDir, 'people-settings.json'),
        autoDetectDirs: [join(userDataDir, 'models', 'people')],
        baseDownloadUrl: customPeopleModelUrl,
        allowedHosts: peopleAllowedHosts,
        allowLoopbackHttpForTests: allowLoopbackForTests,
        assertPathAllowed: testModeConfig.enabled
          ? (targetPath, purpose) => testModeConfig.assertPathAllowed(targetPath, purpose)
          : undefined
      })
      await peopleModelManager.initialize()
      logStartup('peopleModelManager initialized')

      peopleRecognitionCoordinator = new PeopleRecognitionCoordinator({
        catalog,
        modelManager: peopleModelManager,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker(),
        assertPathAllowed: testModeConfig.enabled
          ? (targetPath, purpose) => testModeConfig.assertPathAllowed(targetPath, purpose)
          : undefined,
        shouldYield: () =>
          Boolean(thumbnailCoordinator?.hasInteractiveWorkPending()) ||
          Boolean(semanticSearchCoordinator?.hasActiveSearch()),
        log: logStartup
      })
      peopleRecognitionCoordinator.initialize()

      disposeScanPeopleAuto = coordinator.onProgress((progress) => {
        if (progress.status === 'completed') {
          if (process.env.PV_DISABLE_AUTO_PEOPLE_INDEX !== '1') {
            void peopleRecognitionCoordinator?.triggerAutoIncrementalIfOptedIn()
          }
          if (autoBackupScheduler && backupCoordinator) {
            const ids = backupCoordinator.listDestinations({ enabledOnly: true }).map((d) => d.id)
            autoBackupScheduler.notifyAllDestinations(ids, 'scan_completed')
          }
        }
      })
      disposeImportPeopleAuto = vaultCoordinator.onProgress((progress) => {
        if (progress.status === 'completed') {
          if (process.env.PV_DISABLE_AUTO_PEOPLE_INDEX !== '1') {
            void peopleRecognitionCoordinator?.triggerAutoIncrementalIfOptedIn()
          }
          if (process.env.PV_DISABLE_AUTO_VIDEO_INDEX !== '1') {
            autoVideoIndexScheduler?.schedule(5_000)
          }
          if (autoBackupScheduler && backupCoordinator) {
            const ids = backupCoordinator.listDestinations({ enabledOnly: true }).map((d) => d.id)
            autoBackupScheduler.notifyAllDestinations(ids, 'vault_import_completed')
          }
        }
      })
      logStartup('peopleRecognitionCoordinator initialized')
      updateCoordinator = new UpdateCoordinator({
        adapter: createElectronUpdaterAdapter(),
        currentVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        vaultDrain: activeVaultCoordinator,
        backupDrain: {
          isRunningJob: () =>
            activeBackupCoordinator.isRunningJob() || activeBackupSelfTestCoordinator.isActive(),
          waitForActiveJobToFinish: async () => {
            await Promise.all([
              activeBackupCoordinator.waitForActiveJobToFinish(),
              activeBackupSelfTestCoordinator.waitForCompletion()
            ])
          },
          setUpdateInstallPending: (pending: boolean) => {
            activeBackupCoordinator.setUpdateInstallPending(pending)
            activeBackupSelfTestCoordinator.setUpdateInstallPending(pending)
          }
        },
        backupOperationsDrain: activeBackupOperationsCoordinator,
        exportDrain: activeExportCoordinator,
        journalDrain: activeAnnotationJournal ?? undefined,
        prepareForUpdateQuit: async () => {
          isQuitting = true
          await shutdownServicesForQuit({ skipUpdaterShutdown: true })
        },
        log: logStartup
      })

      const senderValidator = createSenderValidator({
        getTrustedWebContentsId: () => mainWindow?.webContents.id,
        location
      })

      onnxMediaWorkerClient = new OnnxMediaWorkerClient({
        log: logStartup,
        workerBudget: appWorkerBudget,
        tryReleaseExternalIdleWorker: () => tryReleaseExternalIdleWorker(),
        idleReleaseMs: resourceProfile.workerIdleMs
      })

      videoRecoveryService = new VideoRecoveryService({
        catalog,
        userDataDir,
        resourcesPath: process.resourcesPath,
        isPackaged: app.isPackaged
      })

      videoFrameIdentityDetector = new VideoFrameIdentityDetector({
        modelManager: peopleModelManager,
        onnxClient: onnxMediaWorkerClient,
        log: logStartup
      })

      videoVisualIndexService = new VideoVisualIndexService({
        catalog,
        userDataDir,
        resourcesPath: process.resourcesPath,
        isPackaged: app.isPackaged,
        getModelInstallDir: () => semanticModelManager?.getActiveModelInstallDir() ?? null,
        onnxClient: onnxMediaWorkerClient,
        detectFrameIdentities: (bytes, timestampMs) =>
          videoFrameIdentityDetector
            ? videoFrameIdentityDetector.detect(bytes, timestampMs)
            : Promise.resolve([]),
        detectFrameIdentitiesDetailed: (bytes, timestampMs, opts) =>
          videoFrameIdentityDetector
            ? videoFrameIdentityDetector.detectDetailed(bytes, timestampMs, opts)
            : Promise.resolve({
                detections: [],
                humanOutcome: 'unavailable' as const,
                petOutcome: 'unavailable' as const,
                humanError: null,
                petError: null
              }),
        isIdentityDetectorReady: () => Boolean(videoFrameIdentityDetector?.isAnyModelAvailable()),
        getIdentityModalityAvailability: () =>
          videoFrameIdentityDetector
            ? videoFrameIdentityDetector.getModalityAvailability()
            : { humanAvailable: false, petAvailable: false }
      })

      autoVideoIndexScheduler = new AutoVideoIndexScheduler({
        videoVisualIndexService,
        batchSize: 3,
        idleIntervalMs: 2_000,
        shouldYield: () =>
          Boolean(thumbnailCoordinator?.hasInteractiveWorkPending()) ||
          Boolean(semanticSearchCoordinator?.hasActiveSearch()),
        onBatchIndexed: () => {
          const win = mainWindow
          if (win && !win.isDestroyed()) {
            win.webContents.send(IPC_CHANNELS.MEDIA_LIBRARY_UPDATED_EVENT, {
              reclassifiedCount: 0
            })
          }
        },
        log: logStartup
      })
      if (process.env.PV_DISABLE_AUTO_VIDEO_INDEX !== '1') {
        autoVideoIndexScheduler.schedule(8_000)
      }

      disposeSemanticVideoAuto = semanticModelManager.onStatusChange((status) => {
        if (status.state === 'ready' && process.env.PV_DISABLE_AUTO_VIDEO_INDEX !== '1') {
          autoVideoIndexScheduler?.schedule(2_000)
        }
      })
      disposePeopleVideoAuto = peopleModelManager.onStatus((status) => {
        if (status.state === 'ready') {
          videoVisualIndexService?.resetIdentityBackfillTracking()
          if (process.env.PV_DISABLE_AUTO_VIDEO_INDEX !== '1') {
            autoVideoIndexScheduler?.schedule(2_000)
          }
        }
      })

      docVisualSearchCoordinator = new DocumentVisualSearchCoordinator({
        catalog,
        getModelInstallDir: () => semanticModelManager?.getActiveModelInstallDir() ?? null,
        onnxClient: onnxMediaWorkerClient
      })

      registerVideoDocVisualHandlers({
        validateSender: senderValidator,
        videoRecoveryService,
        videoVisualIndexService,
        videoPlaybackCoordinator,
        documentVisualSearchCoordinator: docVisualSearchCoordinator,
        catalog,
        userDataDir
      })

      const testSelectRootsRaw =
        testModeConfig.enabled && process.env.PV_TEST_SELECT_ROOTS
          ? process.env.PV_TEST_SELECT_ROOTS.split(';')
              .map((p) => p.trim())
              .filter(Boolean)
          : null

      registerIpcHandlers({
        validateSender: senderValidator,
        catalog,
        portraitCropService,
        peopleModelManager,
        peopleRecognitionCoordinator,
        coordinator,
        vaultCoordinator,
        thumbnailCoordinator,
        thumbnailPrepCoordinator,
        similarityCoordinator,
        semanticModelManager,
        semanticIndexCoordinator,
        semanticSearchCoordinator,
        photoMetadataCoordinator,
        documentExtractionCoordinator,
        ocrModelManager,
        documentOcrCoordinator,
        docSemanticModelManager,
        docSemanticCoordinator,
        docSearchCoordinator,
        unifiedSearchCoordinator,
        photoSearchCoordinator,
        documentClassificationCoordinator,
        documentGalleryPreviewCoordinator,
        exportCoordinator,
        backupCoordinator,
        autoBackupScheduler,
        backupOperationsCoordinator,
        backupSelfTestCoordinator,
        videoPlaybackCoordinator,
        appWorkerBudget,
        onnxMediaWorkerClient,
        googleDriveAuth,
        simulatedGoogleDrive,
        updateCoordinator,
        userDataDir,
        testModeConfig,
        getMainWindow: () => mainWindow,
        ...(testSelectRootsRaw && testSelectRootsRaw.length > 0 && testModeConfig.enabled
          ? {
              selectDirectories: async () => {
                const validated = testSelectRootsRaw.map((p) =>
                  testModeConfig.assertPathAllowed(p, 'test source folder selection')
                )
                return { cancelled: false, filePaths: validated }
              }
            }
          : {})
      })
      logStartup('registerIpcHandlers completed')

      // Remove stale, untouched read-only document copies; externally edited copies are kept.
      void cleanupStagedDocumentCopies(join(app.getPath('userData'), 'temp-doc-open')).catch(
        () => {}
      )
      // Strictly gated TEST MODE main-process responsiveness logger (no overhead unless enabled).
      if (testModeConfig.enabled && process.env.PV_TEST_PERF_LOG === '1') {
        const stallTracker = createMainStallTracker(true)
        setGlobalMainStallTracker(stallTracker)
        const perfLogPath = join(testModeConfig.userDataDir, 'main-perf.jsonl')
        const loopHist = monitorEventLoopDelay({ resolution: 20 })
        loopHist.enable()
        const flushPerfSample = (): void => {
          try {
            const mem = process.memoryUsage()
            const maxMs = Number((loopHist.max / 1e6).toFixed(2))
            const stall = stallTracker.snapshotAndReset(maxMs)
            const line = JSON.stringify({
              ts: Date.now(),
              p50Ms: Number((loopHist.percentile(50) / 1e6).toFixed(2)),
              p95Ms: Number((loopHist.percentile(95) / 1e6).toFixed(2)),
              p99Ms: Number((loopHist.percentile(99) / 1e6).toFixed(2)),
              maxMs,
              meanMs: Number((loopHist.mean / 1e6).toFixed(2)),
              rssMB: Number((mem.rss / (1024 * 1024)).toFixed(1)),
              heapUsedMB: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
              stallOver250ms: stall.stallOver250ms,
              stallOver1000ms: stall.stallOver1000ms,
              activeOps: stall.activeOps,
              recentOps: stall.recentOps
            })
            appendFileSync(perfLogPath, `${line}\n`, 'utf8')
            loopHist.reset()
          } catch {
            /* ignore telemetry write failure in TEST MODE */
          }
        }
        const perfTimer = setInterval(flushPerfSample, 1000)
        perfTimer.unref?.()
        app.once('before-quit', () => {
          clearInterval(perfTimer)
          flushPerfSample()
          loopHist.disable()
        })
      }
      createWindow()
      updateCoordinator.scheduleStartupCheck()

      app.on('activate', () => {
        logStartup('app activate event')
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    })
    .catch((err) => {
      void handleFatalStartupError(err, {
        appVersion: app.getVersion(),
        logPath: getStartupLogPath(),
        showDialog: shouldShowStartupErrorDialog({ env: process.env, argv: process.argv }),
        logStartup,
        showErrorBox: (title, content) => dialog.showErrorBox(title, content),
        exit: (code) => app.exit(code),
        shutdownServices: () => shutdownServicesForQuit(),
        releaseSingleInstanceLock: () => app.releaseSingleInstanceLock()
      })
    })

  app.on('before-quit', (event) => {
    logStartup(`before-quit event: isQuitting=${isQuitting}`)
    if (!isQuitting) {
      isQuitting = true
      event.preventDefault()
      void shutdownServicesForQuit().finally(() => {
        logStartup('calling final app.quit()')
        app.quit()
      })
    }
  })

  app.on('window-all-closed', () => {
    logStartup('window-all-closed event')
    if (process.platform !== 'darwin') app.quit()
  })
}
