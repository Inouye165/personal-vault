import { parentPort } from 'node:worker_threads'
import { readAndVerifySourceFile } from '../thumbnails/decoder'
import { identifyNonPhotoImage, unsupportedPhotoReason } from '../thumbnails/file-content'
import { openSharpFromImageBuffer } from '../thumbnails/heic-decoder'
import { HumanFaceAdapter } from './human-adapter'
import { PetRecognitionAdapter } from './pet-adapter'
import type { WorkerAnalyzeRequest, WorkerAnalyzeResult, WorkerDetectedSubject } from './types'

type WorkerIncomingMessage =
  | { readonly type: 'analyze'; readonly requestId: number; readonly req: WorkerAnalyzeRequest }
  | { readonly type: 'release'; readonly requestId: number }
  | { readonly type: 'shutdown' }

const humanAdapter = new HumanFaceAdapter()
const petAdapter = new PetRecognitionAdapter()
let idleTimer: ReturnType<typeof setTimeout> | null = null
let queue: Promise<void> = Promise.resolve()
let activitySeq = 0
const IDLE_UNLOAD_MS = 30_000

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function resetIdleTimer(): void {
  clearIdleTimer()
  const armedSeq = activitySeq
  idleTimer = setTimeout(() => {
    idleTimer = null
    queue = queue
      .then(async () => {
        if (armedSeq !== activitySeq) return
        await releaseSessions()
      })
      .catch(() => {})
  }, IDLE_UNLOAD_MS)
  idleTimer.unref?.()
}

async function releaseSessions(): Promise<void> {
  clearIdleTimer()
  await Promise.all([humanAdapter.dispose(), petAdapter.dispose()])
}

export async function analyzeImageInWorker(
  req: WorkerAnalyzeRequest
): Promise<WorkerAnalyzeResult> {
  activitySeq++
  clearIdleTimer()
  try {
    const readRes = await readAndVerifySourceFile({
      sourcePath: req.filePath,
      expectedByteSize: req.expectedByteSize,
      expectedMtimeMs: req.expectedMtimeMs,
      expectedSha256: req.expectedSha256,
      approvedRoots: req.approvedRoots
    })

    if (readRes.status === 'unsupported') {
      return {
        status: 'unsupported',
        executionProviderUsed: null,
        subjects: [],
        errorCode: 'UNSUPPORTED_FORMAT',
        errorMessage: readRes.reason
      }
    }
    if (readRes.status === 'error') {
      return {
        status: 'error',
        executionProviderUsed: null,
        subjects: [],
        errorCode: readRes.code,
        errorMessage: readRes.message
      }
    }

    const nonPhotoFormat = identifyNonPhotoImage(readRes.fileBuffer)
    if (nonPhotoFormat) {
      return {
        status: 'unsupported',
        executionProviderUsed: null,
        computedSha256: readRes.computedSha256,
        subjects: [],
        errorCode: 'UNSUPPORTED_FORMAT',
        errorMessage: unsupportedPhotoReason(nonPhotoFormat)
      }
    }

    let origRgb: Buffer
    let origW: number
    let origH: number
    try {
      const opened = await openSharpFromImageBuffer(readRes.fileBuffer, 100_000_000, {
        lenient: true
      })
      const decoded = await opened.image
        .toColorspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      origRgb = decoded.data
      origW = decoded.info.width
      origH = decoded.info.height
      if (origW < 4 || origH < 4 || decoded.info.channels !== 3) {
        return {
          status: 'unsupported',
          executionProviderUsed: null,
          computedSha256: readRes.computedSha256,
          subjects: [],
          errorCode: 'UNSUPPORTED_DIMENSIONS',
          errorMessage:
            origW < 4 || origH < 4
              ? `Image is too small (${origW}×${origH} pixels) for face or pet recognition.`
              : 'Image color format cannot be analyzed for face or pet recognition.'
        }
      }
    } catch (err) {
      return {
        status: 'error',
        executionProviderUsed: null,
        computedSha256: readRes.computedSha256,
        subjects: [],
        errorCode: 'DECODE_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err)
      }
    }

    const subjects: WorkerDetectedSubject[] = []
    let providerUsed: string | null = null

    if (req.manualBox) {
      if (req.manualBox.subjectKind === 'human_face' && req.yunetPath && req.sfacePath) {
        providerUsed = await humanAdapter.ensureInitialized(
          req.yunetPath,
          req.sfacePath,
          req.executionProvider
        )
        subjects.push(await humanAdapter.embedManualBox(origRgb, origW, origH, req.manualBox.bbox))
      } else if (req.manualBox.subjectKind === 'pet' && req.dinov2Path) {
        providerUsed = await petAdapter.ensureInitialized(
          req.rtdetrPath,
          req.dinov2Path,
          req.executionProvider
        )
        subjects.push(
          await petAdapter.embedManualBox(
            origRgb,
            origW,
            origH,
            req.manualBox.bbox,
            req.manualBox.species
          )
        )
      }
      return {
        status: 'ok',
        executionProviderUsed: providerUsed,
        computedSha256: readRes.computedSha256,
        subjects
      }
    }

    if (req.yunetPath && req.sfacePath) {
      providerUsed = await humanAdapter.ensureInitialized(
        req.yunetPath,
        req.sfacePath,
        req.executionProvider
      )
      const faces = await humanAdapter.detectAndEmbed(origRgb, origW, origH)
      subjects.push(...faces)
    }

    if (req.rtdetrPath && req.dinov2Path) {
      const petEp = await petAdapter.ensureInitialized(
        req.rtdetrPath,
        req.dinov2Path,
        req.executionProvider
      )
      providerUsed =
        providerUsed === null ? petEp : providerUsed === 'dml' && petEp === 'dml' ? 'dml' : 'cpu'
      const pets = await petAdapter.detectAndEmbed(origRgb, origW, origH)
      subjects.push(...pets)
    }

    return {
      status: 'ok',
      executionProviderUsed: providerUsed,
      computedSha256: readRes.computedSha256,
      subjects
    }
  } finally {
    resetIdleTimer()
  }
}

if (parentPort) {
  parentPort.on('message', (msg: WorkerIncomingMessage) => {
    activitySeq++
    clearIdleTimer()
    queue = queue
      .then(async () => {
        if (msg.type === 'shutdown') {
          await releaseSessions()
          parentPort?.close()
          return
        }
        if (msg.type === 'release') {
          await releaseSessions()
          parentPort?.postMessage({ type: 'release_ack', requestId: msg.requestId })
          return
        }
        if (msg.type === 'analyze') {
          try {
            const result = await analyzeImageInWorker(msg.req)
            parentPort?.postMessage({
              type: 'analyze_result',
              requestId: msg.requestId,
              result
            })
          } catch (err) {
            parentPort?.postMessage({
              type: 'analyze_result',
              requestId: msg.requestId,
              result: {
                status: 'error',
                executionProviderUsed: null,
                subjects: [],
                errorCode: 'WORKER_ERROR',
                errorMessage: err instanceof Error ? err.message : String(err)
              } satisfies WorkerAnalyzeResult
            })
          }
        }
      })
      .catch(() => {})
  })
}
