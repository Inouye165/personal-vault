import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type {
  PeopleModelStatusDto,
  PeopleRecognitionProgressDto
} from '../../../shared/validation/people-ipc-schemas'
import { resolveReadableFileLocation } from '../backup/recovered-file-resolver'
import type { CatalogDatabase } from '../catalog/database'
import {
  acquireWorkerBudgetSlot,
  type AppWorkerBudget,
  type WorkerBudgetReservation
} from '../worker-budget'
import { resolveMainWorkerScriptPath } from '../worker-path'
import { recalculateMatchesAndClusters } from './clustering'
import { HUMAN_RECOGNITION_VERSION, PET_RECOGNITION_VERSION } from './manifest'
import type { IdentityJobItemRecord, WorkerAnalyzeRequest, WorkerAnalyzeResult } from './types'

export interface PeopleModelProvider {
  getStatus: () => PeopleModelStatusDto
  getResolvedArtifactPaths: () => {
    readonly yunetPath: string | null
    readonly sfacePath: string | null
    readonly rtdetrPath: string | null
    readonly dinov2Path: string | null
  }
  getExecutionProviderPreference: () => 'auto' | 'dml' | 'cpu'
  setActiveProviderDescription?: (description: string | null) => void
  hasOptedIn: () => boolean
  markOptedIn: () => void
  onStatus: (cb: (status: PeopleModelStatusDto) => void) => () => void
}

export interface PeopleRecognitionCoordinatorOptions {
  readonly catalog: CatalogDatabase
  readonly modelManager: PeopleModelProvider
  readonly workerBudget?: AppWorkerBudget
  readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  readonly workerPath?: string
  readonly analyzeImage?: (req: WorkerAnalyzeRequest) => Promise<WorkerAnalyzeResult>
  readonly assertPathAllowed?: (targetPath: string, purpose: string) => string
  readonly batchSize?: number
  readonly shouldYield?: () => boolean
  readonly onProgressChanged?: (progress: PeopleRecognitionProgressDto) => void
  readonly log?: (msg: string) => void
}

const INFERENCE_TIMEOUT_MS = 60_000

export class PeopleRecognitionCoordinator {
  private readonly catalog: CatalogDatabase
  private readonly modelManager: PeopleModelProvider
  private readonly workerBudget?: AppWorkerBudget
  private readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  private readonly customWorkerPath?: string
  private readonly customAnalyzer?: (req: WorkerAnalyzeRequest) => Promise<WorkerAnalyzeResult>
  private readonly assertPathAllowed?: (targetPath: string, purpose: string) => string
  private readonly batchSize: number
  private readonly shouldYield?: () => boolean
  private readonly log?: (msg: string) => void

  private resolvedWorkerPath: string | null = null
  private activeJobId: string | null = null
  private loopPromise: Promise<void> | null = null
  private inFlightManualOps = new Set<Promise<void>>()
  private pauseRequested = false
  private cancelRequested = false
  private isShutdown = false
  private admissionAbortController = new AbortController()
  private isStarting = false
  private executionProviderUsed: string | null = null
  private listeners = new Set<(p: PeopleRecognitionProgressDto) => void>()

  private worker: Worker | null = null
  private readonly terminatingWorkers = new Set<Worker>()
  private spawningWorkerPromise: Promise<Worker> | null = null
  private workerRequestSeq = 0
  private workerPending = new Map<
    number,
    {
      resolve: (res: unknown) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  public constructor(options: PeopleRecognitionCoordinatorOptions) {
    this.catalog = options.catalog
    this.modelManager = options.modelManager
    this.workerBudget = options.workerBudget
    this.tryReleaseExternalIdleWorker = options.tryReleaseExternalIdleWorker
    this.customWorkerPath = options.workerPath
    this.customAnalyzer = options.analyzeImage
    this.assertPathAllowed = options.assertPathAllowed
    this.batchSize = Math.max(1, options.batchSize ?? 8)
    this.shouldYield = options.shouldYield
    this.log = options.log
    if (options.onProgressChanged) {
      this.listeners.add(options.onProgressChanged)
    }
  }

  public initialize(): void {
    if (this.catalog.isClosed()) return
    const repo = this.catalog.getPeopleRepository()
    const interrupted = repo.markRunningRecognitionJobsAsInterrupted()
    if (interrupted > 0) {
      this.log?.(`Marked ${interrupted} interrupted People & Pets recognition job(s)`)
    }
    const cleanedRefs = repo.cleanupIncompatibleReferences()
    if (cleanedRefs > 0) {
      this.log?.(`Removed ${cleanedRefs} incompatible reference vector link(s) on startup`)
    }
    this.emitProgress()
  }

  public getDiagnostics(): { readonly liveWorkers: number } {
    return { liveWorkers: (this.worker ? 1 : 0) + this.terminatingWorkers.size }
  }

  public onProgress(cb: (progress: PeopleRecognitionProgressDto) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private emitProgress(): void {
    const snap = this.getProgress()
    for (const cb of this.listeners) {
      try {
        cb(snap)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  public getProgress(): PeopleRecognitionProgressDto {
    if (this.catalog.isClosed()) {
      return {
        jobId: null,
        status: 'idle',
        scopeMode: null,
        totalPhotos: 0,
        processedPhotos: 0,
        reusedPhotos: 0,
        analyzedPhotos: 0,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        detectedFaces: 0,
        detectedPets: 0,
        coverageAnalyzed: 0,
        coverageTotalEligible: 0,
        executionProviderUsed: this.executionProviderUsed,
        errorMessage: null,
        updatedAtMs: Date.now()
      }
    }
    const repo = this.catalog.getPeopleRepository()
    const latest = repo.getLatestRecognitionJob()
    const modelStatus = this.modelManager.getStatus()
    const coverage = repo.getCoverageCounts({
      humanModelVersion: modelStatus.humanReady ? HUMAN_RECOGNITION_VERSION : null,
      petModelVersion: modelStatus.petReady ? PET_RECOGNITION_VERSION : null
    })

    if (!latest) {
      return {
        jobId: null,
        status: 'idle',
        scopeMode: null,
        totalPhotos: 0,
        processedPhotos: 0,
        reusedPhotos: 0,
        analyzedPhotos: 0,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        detectedFaces: 0,
        detectedPets: 0,
        coverageAnalyzed: coverage.analyzedCount,
        coverageTotalEligible: coverage.totalEligible,
        executionProviderUsed: this.executionProviderUsed,
        errorMessage: null,
        updatedAtMs: Date.now()
      }
    }

    return {
      jobId: latest.id,
      status: latest.status,
      scopeMode: latest.scopeMode,
      totalPhotos: latest.totalPhotos,
      processedPhotos: latest.processedPhotos,
      reusedPhotos: latest.reusedPhotos,
      analyzedPhotos: latest.analyzedPhotos,
      unsupportedPhotos: latest.unsupportedPhotos,
      failedPhotos: latest.failedPhotos,
      detectedFaces: latest.detectedFaces,
      detectedPets: latest.detectedPets,
      coverageAnalyzed: coverage.analyzedCount,
      coverageTotalEligible: coverage.totalEligible,
      executionProviderUsed: this.executionProviderUsed,
      errorMessage: latest.errorMessage,
      updatedAtMs: latest.updatedAtMs
    }
  }

  public reembedObservationsInBackground(observationIds: readonly string[]): void {
    if (observationIds.length === 0 || this.isShutdown || this.catalog.isClosed()) return
    const cappedIds = observationIds.slice(0, 60)
    const task = (async () => {
      for (const obsId of cappedIds) {
        if (this.isShutdown || this.catalog.isClosed()) break
        try {
          await this.embedManualObservationIfReady(obsId)
        } catch (err) {
          this.log?.(
            `Re-embedding skipped for ${obsId}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      if (!this.isShutdown && !this.catalog.isClosed()) {
        try {
          this.recomputeSuggestions()
        } catch {
          // ignore
        }
      }
    })()
    this.inFlightManualOps.add(task)
    void task.finally(() => {
      this.inFlightManualOps.delete(task)
    })
  }

  public async waitForIdle(): Promise<void> {
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {})
    }
    if (this.inFlightManualOps.size > 0) {
      await Promise.allSettled([...this.inFlightManualOps])
    }
  }

  public recomputeSuggestions(): number {
    if (this.catalog.isClosed()) return 0
    return recalculateMatchesAndClusters(this.catalog.getPeopleRepository())
  }

  public async start(req?: {
    readonly scopeMode?: 'all' | 'human' | 'pet' | 'incremental'
    readonly preferGpu?: boolean
  }): Promise<PeopleRecognitionProgressDto> {
    if (this.isShutdown || this.catalog.isClosed()) {
      throw new Error('Recognition service is shut down')
    }
    if (this.isStarting || (this.activeJobId && this.loopPromise)) {
      return this.getProgress()
    }

    this.isStarting = true
    try {
      const modelStatus = this.modelManager.getStatus()
      const scopeMode = req?.scopeMode ?? 'all'
      if (!modelStatus.humanReady && !modelStatus.petReady) {
        throw new Error('People & Pets recognition models are not installed yet.')
      }
      if (scopeMode === 'human' && !modelStatus.humanReady) {
        throw new Error('Human face recognition models are not installed yet.')
      }
      if (scopeMode === 'pet' && !modelStatus.petReady) {
        throw new Error('Pet recognition models are not installed yet.')
      }

      this.modelManager.markOptedIn()
      const humanVer =
        scopeMode !== 'pet' && modelStatus.humanReady ? HUMAN_RECOGNITION_VERSION : null
      const petVer = scopeMode !== 'human' && modelStatus.petReady ? PET_RECOGNITION_VERSION : null

      const repo = this.catalog.getPeopleRepository()
      const job = repo.createRecognitionJob({
        scopeMode,
        humanModelVersion: humanVer,
        petModelVersion: petVer
      })

      if (job.totalPhotos === 0 || job.status === 'completed') {
        recalculateMatchesAndClusters(repo)
        this.emitProgress()
        return this.getProgress()
      }

      this.activeJobId = job.id
      this.pauseRequested = false
      this.cancelRequested = false
      this.resetAdmissionAbortController()
      this.loopPromise = this.runJobLoop(job.id, humanVer, petVer).finally(() => {
        if (this.activeJobId === job.id) {
          this.activeJobId = null
          this.loopPromise = null
        }
      })

      this.emitProgress()
      return this.getProgress()
    } finally {
      this.isStarting = false
    }
  }

  private resetAdmissionAbortController(): void {
    if (this.admissionAbortController.signal.aborted) {
      this.admissionAbortController = new AbortController()
    }
  }

  private abortAdmission(): void {
    const prev = this.admissionAbortController
    this.admissionAbortController = new AbortController()
    prev.abort()
  }

  public async pause(): Promise<PeopleRecognitionProgressDto> {
    if (!this.activeJobId) return this.getProgress()
    this.pauseRequested = true
    this.abortAdmission()
    if (!this.catalog.isClosed()) {
      this.catalog.getPeopleRepository().updateRecognitionJobStatus(this.activeJobId, 'paused')
      this.emitProgress()
    }
    await this.waitForIdle()
    await this.releaseIdleWorker()
    return this.getProgress()
  }

  public async resume(): Promise<PeopleRecognitionProgressDto> {
    if (this.isShutdown || this.catalog.isClosed()) {
      throw new Error('Recognition service is shut down')
    }
    if (this.activeJobId && this.loopPromise) {
      if (!this.pauseRequested && !this.cancelRequested) {
        return this.getProgress()
      }
      await this.waitForIdle()
    }
    const repo = this.catalog.getPeopleRepository()
    const latest = repo.getLatestRecognitionJob()
    if (!latest || (latest.status !== 'paused' && latest.status !== 'interrupted')) {
      return this.start({ scopeMode: 'incremental' })
    }

    const modelStatus = this.modelManager.getStatus()
    if (!modelStatus.humanReady && !modelStatus.petReady) {
      throw new Error('People & Pets recognition models are not installed yet.')
    }
    if (latest.scopeMode === 'human' && !modelStatus.humanReady) {
      throw new Error('Human face recognition models are not installed yet.')
    }
    if (latest.scopeMode === 'pet' && !modelStatus.petReady) {
      throw new Error('Pet recognition models are not installed yet.')
    }

    const humanVer =
      latest.scopeMode !== 'pet' && modelStatus.humanReady ? HUMAN_RECOGNITION_VERSION : null
    const petVer =
      latest.scopeMode !== 'human' && modelStatus.petReady ? PET_RECOGNITION_VERSION : null

    repo.updateRecognitionJobStatus(latest.id, 'running')
    this.activeJobId = latest.id
    this.pauseRequested = false
    this.cancelRequested = false
    this.resetAdmissionAbortController()
    this.loopPromise = this.runJobLoop(latest.id, humanVer, petVer).finally(() => {
      if (this.activeJobId === latest.id) {
        this.activeJobId = null
        this.loopPromise = null
      }
    })
    this.emitProgress()
    return this.getProgress()
  }

  public async cancel(): Promise<PeopleRecognitionProgressDto> {
    if (this.catalog.isClosed()) {
      return this.getProgress()
    }
    const repo = this.catalog.getPeopleRepository()
    const latest = this.activeJobId
      ? repo.getRecognitionJob(this.activeJobId)
      : repo.getLatestRecognitionJob()
    this.cancelRequested = true
    this.abortAdmission()
    if (
      latest &&
      (latest.status === 'running' || latest.status === 'paused' || latest.status === 'interrupted')
    ) {
      repo.updateRecognitionJobStatus(latest.id, 'cancelled')
      this.emitProgress()
    }
    await this.waitForIdle()
    await this.releaseIdleWorker()
    return this.getProgress()
  }

  public async triggerAutoIncrementalIfOptedIn(): Promise<void> {
    if (this.isShutdown || this.catalog.isClosed()) return
    if (!this.modelManager.hasOptedIn()) return
    const status = this.modelManager.getStatus()
    if (!status.humanReady && !status.petReady) return
    if (this.activeJobId && this.loopPromise) return
    const cov = this.catalog.getPeopleRepository().getCoverageCounts({
      humanModelVersion: status.humanReady ? HUMAN_RECOGNITION_VERSION : null,
      petModelVersion: status.petReady ? PET_RECOGNITION_VERSION : null
    })
    if (cov.analyzedCount < cov.totalEligible) {
      await this.start({ scopeMode: 'incremental' }).catch(() => {})
    }
  }

  public async embedManualObservationIfReady(observationId: string): Promise<void> {
    if (this.isShutdown || this.catalog.isClosed()) return
    const task = (async () => {
      const repo = this.catalog.getPeopleRepository()
      const obs = repo.getObservationById(observationId)
      if (!obs) return
      const paths = this.modelManager.getResolvedArtifactPaths()
      if (obs.subjectKind === 'human_face' && (!paths.yunetPath || !paths.sfacePath)) return
      if (obs.subjectKind === 'pet' && !paths.dinov2Path) return
      if (obs.subjectKind !== 'human_face' && obs.subjectKind !== 'pet') return

      const readable = resolveReadableFileLocation(this.catalog, obs.fileLocationId, {
        verifyPayloadHash: false,
        preferVaultCopy: true,
        allowVaultCopyFallbackForUnavailableSource: true
      })
      if (!readable.ok) return
      if (this.assertPathAllowed) {
        this.assertPathAllowed(readable.filePath, 'manual People & Pets embedding source')
      }

      try {
        const res = await this.invokeAnalyzer({
          filePath: readable.filePath,
          expectedByteSize: readable.expectedByteSize,
          expectedMtimeMs: readable.expectedMtimeMs,
          expectedSha256: readable.expectedSha256,
          approvedRoots: readable.approvedRoots,
          yunetPath: paths.yunetPath,
          sfacePath: paths.sfacePath,
          rtdetrPath: paths.rtdetrPath,
          dinov2Path: paths.dinov2Path,
          executionProvider: this.modelManager.getExecutionProviderPreference(),
          manualBox: {
            subjectKind: obs.subjectKind,
            species: obs.species,
            bbox: obs.bbox
          }
        })
        if (res.executionProviderUsed) {
          this.executionProviderUsed = res.executionProviderUsed
          this.modelManager.setActiveProviderDescription?.(
            res.executionProviderUsed === 'dml' ? 'Windows GPU (DirectML)' : 'CPU'
          )
        }
        if (res.status === 'ok' && res.subjects[0] && !this.catalog.isClosed()) {
          const sub = res.subjects[0]
          repo.saveEmbeddingForManualObservation({
            observationId: obs.id,
            contentSha256: res.computedSha256 ?? readable.expectedSha256,
            modelId: sub.modelId ?? 'unknown',
            modelCommit: sub.modelCommit ?? 'unknown',
            modelManifestSha256: sub.modelManifestSha256 ?? 'unknown',
            preprocessingVersion: sub.preprocessingVersion ?? 'v1',
            vector: sub.vector
          })
        }
      } catch (err) {
        this.log?.(
          `Manual observation embedding skipped for ${obs.id}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })()

    this.inFlightManualOps.add(task)
    try {
      await task
    } finally {
      this.inFlightManualOps.delete(task)
    }
  }

  private async runJobLoop(
    jobId: string,
    humanVer: string | null,
    petVer: string | null
  ): Promise<void> {
    const repo = this.catalog.getPeopleRepository()
    let processedSinceCluster = 0

    try {
      while (!this.pauseRequested && !this.cancelRequested && !this.isShutdown) {
        if (this.shouldYield?.()) {
          await new Promise((r) => setTimeout(r, 40))
          continue
        }
        const batch = repo.getPendingRecognitionJobItems(jobId, this.batchSize)
        if (batch.length === 0) break

        for (const item of batch) {
          if (this.pauseRequested || this.cancelRequested || this.isShutdown) break
          while (
            this.shouldYield?.() &&
            !this.pauseRequested &&
            !this.cancelRequested &&
            !this.isShutdown
          ) {
            await new Promise((r) => setTimeout(r, 40))
          }
          if (this.pauseRequested || this.cancelRequested || this.isShutdown) break
          await this.processSingleItem(jobId, item, humanVer, petVer)
          processedSinceCluster++
          if (processedSinceCluster >= 12) {
            recalculateMatchesAndClusters(repo)
            processedSinceCluster = 0
          }
          this.emitProgress()
        }
      }

      if (!this.cancelRequested && !this.isShutdown) {
        recalculateMatchesAndClusters(repo)
      }
      const latest = repo.getRecognitionJob(jobId)
      if (latest) {
        if (this.cancelRequested) {
          repo.updateRecognitionJobStatus(jobId, 'cancelled')
        } else if (this.pauseRequested) {
          repo.updateRecognitionJobStatus(jobId, 'paused')
        } else if (!this.isShutdown && latest.status === 'running') {
          repo.updateRecognitionJobStatus(jobId, 'completed')
        }
      }
      this.emitProgress()
    } catch (err) {
      if (!this.cancelRequested && !this.pauseRequested && !this.isShutdown) {
        const msg = err instanceof Error ? err.message : String(err)
        repo.updateRecognitionJobStatus(jobId, 'failed', msg)
        this.emitProgress()
      }
    } finally {
      if (!this.isShutdown) {
        await this.releaseIdleWorker().catch(() => {})
      }
    }
  }

  private async processSingleItem(
    jobId: string,
    item: IdentityJobItemRecord,
    humanVer: string | null,
    petVer: string | null
  ): Promise<void> {
    const repo = this.catalog.getPeopleRepository()
    const fileRecord = this.catalog.getFileLocationById(item.fileLocationId)
    const contentSha256 = fileRecord?.activeHash ?? null
    const contentRevision = `rev:${item.discoveryObservationId}:${item.expectedByteSize}:${item.expectedMtimeMs ?? 'none'}:${contentSha256 ?? 'none'}`

    // Duplicate-content inference reuse
    if (contentSha256) {
      const reusable = repo.findReusableObservationsBySha256({
        contentSha256,
        excludeFileLocationId: item.fileLocationId,
        humanModelVersion: humanVer,
        petModelVersion: petVer
      })
      if (reusable) {
        const scopedReusable = reusable.observations.filter((o) =>
          o.subjectKind === 'human_face' ? Boolean(humanVer) : Boolean(petVer)
        )
        repo.saveAutoObservationsForPhoto({
          fileLocationId: item.fileLocationId,
          discoveryObservationId: item.discoveryObservationId,
          contentSha256,
          contentRevision,
          humanModelVersion: humanVer,
          petModelVersion: petVer,
          status: scopedReusable.length > 0 ? 'analyzed' : 'no_subjects',
          observations: scopedReusable.map((o) => ({
            fileLocationId: item.fileLocationId,
            discoveryObservationId: item.discoveryObservationId,
            contentSha256,
            contentRevision,
            subjectKind: o.subjectKind,
            species: o.species,
            bbox: o.bbox,
            landmarks: o.landmarksJson ? (JSON.parse(o.landmarksJson) as [number, number][]) : null,
            detectorModelId: o.detectorModelId ?? 'reused',
            detectorVersion: o.detectorVersion ?? 'reused',
            detectionConfidence: o.detectionConfidence ?? 1,
            qualityScore: o.qualityScore,
            embedding: o.embedding
              ? {
                  modelId: o.embedding.modelId,
                  modelCommit: o.embedding.modelCommit,
                  modelManifestSha256: o.embedding.modelManifestSha256,
                  preprocessingVersion: o.embedding.preprocessingVersion,
                  vector: o.embedding.vector
                }
              : null
          }))
        })
        const facesDetected = scopedReusable.filter((s) => s.subjectKind === 'human_face').length
        const petsDetected = scopedReusable.filter((s) => s.subjectKind === 'pet').length
        repo.markRecognitionJobItemDone({
          jobId,
          itemId: item.id,
          status: 'reused',
          facesDetected,
          petsDetected
        })
        return
      }
    }

    const readable = resolveReadableFileLocation(this.catalog, item.fileLocationId, {
      verifyPayloadHash: false,
      preferVaultCopy: true,
      allowVaultCopyFallbackForUnavailableSource: true
    })
    if (!readable.ok) {
      repo.saveAutoObservationsForPhoto({
        fileLocationId: item.fileLocationId,
        discoveryObservationId: item.discoveryObservationId,
        contentSha256,
        contentRevision,
        humanModelVersion: humanVer,
        petModelVersion: petVer,
        status: 'error',
        errorCode: readable.errorCode,
        errorMessage: readable.errorMessage,
        observations: []
      })
      repo.markRecognitionJobItemDone({
        jobId,
        itemId: item.id,
        status: 'failed',
        facesDetected: 0,
        petsDetected: 0,
        errorCode: readable.errorCode,
        errorMessage: readable.errorMessage
      })
      return
    }

    let res: WorkerAnalyzeResult
    try {
      if (this.assertPathAllowed) {
        this.assertPathAllowed(readable.filePath, 'People & Pets recognition source image')
      }

      const paths = this.modelManager.getResolvedArtifactPaths()
      res = await this.invokeAnalyzer({
        filePath: readable.filePath,
        expectedByteSize: readable.expectedByteSize,
        expectedMtimeMs: readable.expectedMtimeMs,
        expectedSha256: readable.expectedSha256,
        approvedRoots: readable.approvedRoots,
        yunetPath: humanVer ? paths.yunetPath : null,
        sfacePath: humanVer ? paths.sfacePath : null,
        rtdetrPath: petVer ? paths.rtdetrPath : null,
        dinov2Path: petVer ? paths.dinov2Path : null,
        executionProvider: this.modelManager.getExecutionProviderPreference()
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      repo.saveAutoObservationsForPhoto({
        fileLocationId: item.fileLocationId,
        discoveryObservationId: item.discoveryObservationId,
        contentSha256,
        contentRevision,
        humanModelVersion: humanVer,
        petModelVersion: petVer,
        status: 'error',
        errorCode: 'WORKER_ANALYZE_FAILED',
        errorMessage: msg,
        observations: []
      })
      repo.markRecognitionJobItemDone({
        jobId,
        itemId: item.id,
        status: 'failed',
        facesDetected: 0,
        petsDetected: 0,
        errorCode: 'WORKER_ANALYZE_FAILED',
        errorMessage: msg
      })
      return
    }

    const effectiveSha = res.computedSha256 ?? contentSha256
    if (res.executionProviderUsed) {
      this.executionProviderUsed = res.executionProviderUsed
      this.modelManager.setActiveProviderDescription?.(
        res.executionProviderUsed === 'dml' ? 'Windows GPU (DirectML)' : 'CPU'
      )
    }

    if (res.status === 'unsupported') {
      repo.saveAutoObservationsForPhoto({
        fileLocationId: item.fileLocationId,
        discoveryObservationId: item.discoveryObservationId,
        contentSha256: effectiveSha,
        contentRevision,
        humanModelVersion: humanVer,
        petModelVersion: petVer,
        status: 'unsupported',
        errorCode: res.errorCode ?? null,
        errorMessage: res.errorMessage ?? null,
        observations: []
      })
      repo.markRecognitionJobItemDone({
        jobId,
        itemId: item.id,
        status: 'unsupported',
        facesDetected: 0,
        petsDetected: 0,
        errorCode: res.errorCode,
        errorMessage: res.errorMessage
      })
      return
    }

    if (res.status === 'error') {
      repo.saveAutoObservationsForPhoto({
        fileLocationId: item.fileLocationId,
        discoveryObservationId: item.discoveryObservationId,
        contentSha256: effectiveSha,
        contentRevision,
        humanModelVersion: humanVer,
        petModelVersion: petVer,
        status: 'error',
        errorCode: res.errorCode ?? null,
        errorMessage: res.errorMessage ?? null,
        observations: []
      })
      repo.markRecognitionJobItemDone({
        jobId,
        itemId: item.id,
        status: 'failed',
        facesDetected: 0,
        petsDetected: 0,
        errorCode: res.errorCode,
        errorMessage: res.errorMessage
      })
      return
    }

    const facesDetected = res.subjects.filter((s) => s.subjectKind === 'human_face').length
    const petsDetected = res.subjects.filter((s) => s.subjectKind === 'pet').length

    repo.saveAutoObservationsForPhoto({
      fileLocationId: item.fileLocationId,
      discoveryObservationId: item.discoveryObservationId,
      contentSha256: effectiveSha,
      contentRevision,
      humanModelVersion: humanVer,
      petModelVersion: petVer,
      status: res.subjects.length > 0 ? 'analyzed' : 'no_subjects',
      observations: res.subjects.map((sub) => ({
        fileLocationId: item.fileLocationId,
        discoveryObservationId: item.discoveryObservationId,
        contentSha256: effectiveSha,
        contentRevision,
        subjectKind: sub.subjectKind,
        species: sub.species,
        bbox: sub.bbox,
        landmarks: sub.landmarks,
        detectorModelId: sub.detectorModelId ?? 'auto',
        detectorVersion: sub.detectorVersion ?? 'v1',
        detectionConfidence: sub.confidence,
        qualityScore: sub.qualityScore,
        embedding: {
          modelId: sub.modelId ?? 'unknown',
          modelCommit: sub.modelCommit ?? 'unknown',
          modelManifestSha256: sub.modelManifestSha256 ?? 'unknown',
          preprocessingVersion: sub.preprocessingVersion ?? 'v1',
          vector: sub.vector
        }
      }))
    })

    repo.markRecognitionJobItemDone({
      jobId,
      itemId: item.id,
      status: 'processed',
      facesDetected,
      petsDetected
    })
  }

  private resolveWorkerPath(): string {
    if (this.resolvedWorkerPath && existsSync(this.resolvedWorkerPath)) {
      return this.resolvedWorkerPath
    }
    const resolved = resolveMainWorkerScriptPath({
      workerFileName: 'people_recognition_worker.js',
      sourceEntryPath: join(__dirname, 'recognition-worker.ts'),
      customPath: this.customWorkerPath,
      moduleDir: __dirname
    })
    this.resolvedWorkerPath = resolved
    return resolved
  }

  private async reserveWorkerBudget(): Promise<WorkerBudgetReservation | null> {
    if (!this.workerBudget) return null
    const admissionSignal = this.admissionAbortController.signal
    return acquireWorkerBudgetSlot({
      budget: this.workerBudget,
      priority: 'background',
      label: 'people-recognition',
      signal: admissionSignal,
      tryReleaseExternalIdleWorker: this.tryReleaseExternalIdleWorker,
      shouldCancel: () => this.isShutdown || this.cancelRequested || this.pauseRequested,
      timeoutMs: 10_000,
      createCancelledError: () =>
        new Error('Recognition job paused or cancelled while waiting for worker slot'),
      createTimeoutError: () =>
        new Error('Background worker budget busy; please resume in a moment')
    })
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.worker) return this.worker
    if (this.spawningWorkerPromise) {
      return this.spawningWorkerPromise
    }
    const spawnPromise = this.spawnWorker().finally(() => {
      if (this.spawningWorkerPromise === spawnPromise) {
        this.spawningWorkerPromise = null
      }
    })
    this.spawningWorkerPromise = spawnPromise
    return spawnPromise
  }

  private async spawnWorker(): Promise<Worker> {
    const workerScript = this.resolveWorkerPath()
    if (!existsSync(workerScript)) {
      throw new Error(`Recognition worker script missing at ${workerScript}`)
    }
    const token = await this.reserveWorkerBudget()
    if (this.isShutdown || this.cancelRequested || this.pauseRequested) {
      if (this.workerBudget && token) {
        this.workerBudget.releaseReservation(token, { aborted: true })
      }
      throw new Error('Recognition job paused or cancelled while waiting for worker slot')
    }
    try {
      const worker = new Worker(workerScript)
      worker.on('message', (msg: { type: string; requestId: number; result?: unknown }) => {
        const pending = this.workerPending.get(msg.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.workerPending.delete(msg.requestId)
        pending.resolve(msg.result)
      })
      worker.on('error', (err) => {
        if (this.worker === worker) {
          this.worker = null
          for (const [, p] of this.workerPending) {
            clearTimeout(p.timer)
            p.reject(err instanceof Error ? err : new Error(String(err)))
          }
          this.workerPending.clear()
        }
      })
      worker.on('exit', () => {
        this.terminatingWorkers.delete(worker)
        if (this.worker === worker) {
          this.worker = null
          for (const [, p] of this.workerPending) {
            clearTimeout(p.timer)
            p.reject(new Error('Recognition worker exited unexpectedly'))
          }
          this.workerPending.clear()
        }
      })
      if (this.workerBudget && token) {
        this.workerBudget.promote(token, worker)
      }
      this.worker = worker
      return worker
    } catch (err) {
      if (this.workerBudget && token) {
        this.workerBudget.releaseReservation(token)
      }
      throw err
    }
  }

  private async invokeAnalyzer(req: WorkerAnalyzeRequest): Promise<WorkerAnalyzeResult> {
    if (this.customAnalyzer) {
      return this.customAnalyzer(req)
    }
    const worker = await this.ensureWorker()
    const requestId = ++this.workerRequestSeq
    return await new Promise<WorkerAnalyzeResult>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.workerPending.delete(requestId)
        const stuck = this.worker
        this.worker = null
        if (stuck) {
          this.terminatingWorkers.add(stuck)
          void stuck.terminate().catch(() => {})
        }
        rejectPromise(new Error('Recognition worker timed out analyzing image'))
      }, INFERENCE_TIMEOUT_MS)
      timer.unref?.()
      this.workerPending.set(requestId, {
        resolve: (res) => resolvePromise(res as WorkerAnalyzeResult),
        reject: rejectPromise,
        timer
      })
      worker.postMessage({ type: 'analyze', requestId, req })
    })
  }

  public async releaseIdleWorker(): Promise<boolean> {
    if (!this.worker) return false
    if (this.workerPending.size > 0) return false
    const worker = this.worker
    this.worker = null
    this.terminatingWorkers.add(worker)
    try {
      await new Promise<void>((resolveExit) => {
        let settled = false
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null
        const finish = (): void => {
          if (settled) return
          settled = true
          if (fallbackTimer) {
            clearTimeout(fallbackTimer)
            fallbackTimer = null
          }
          worker.off('exit', finish)
          resolveExit()
        }
        worker.once('exit', finish)
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null
          void worker.terminate().then(finish, finish)
        }, 5_000)
        fallbackTimer.unref?.()
        try {
          worker.postMessage({ type: 'shutdown' })
        } catch {
          void worker.terminate().then(finish, finish)
        }
      })
      return true
    } catch {
      return false
    } finally {
      this.terminatingWorkers.delete(worker)
    }
  }

  private async forceTerminateWorker(): Promise<void> {
    const worker = this.worker
    this.worker = null
    for (const [, pending] of this.workerPending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Recognition service shut down'))
    }
    this.workerPending.clear()
    if (worker) {
      this.terminatingWorkers.add(worker)
      try {
        await worker.terminate()
      } catch {
        // ignore termination error
      } finally {
        this.terminatingWorkers.delete(worker)
      }
    }
  }

  public async shutdown(): Promise<void> {
    this.isShutdown = true
    this.pauseRequested = true
    this.abortAdmission()
    await this.waitForIdle()
    await this.forceTerminateWorker()
  }
}
