import { parentPort } from 'node:worker_threads'
import { readAndVerifySourceFile } from '../thumbnails/decoder'
import { openSharpFromImageBuffer } from '../thumbnails/heic-decoder'
import { HumanFaceAdapter } from './human-adapter'
import type { WorkerAnalyzeRequest, WorkerAnalyzeResult, WorkerDetectedSubject } from './types'

type WorkerIncomingMessage =
  | { readonly type: 'analyze'; readonly requestId: number; readonly req: WorkerAnalyzeRequest }
  | { readonly type: 'release'; readonly requestId: number }

const humanAdapter = new HumanFaceAdapter()
let idleTimer: ReturnType<typeof setTimeout> | null = null
const IDLE_UNLOAD_MS = 30_000

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function resetIdleTimer(): void {
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    void releaseSessions()
  }, IDLE_UNLOAD_MS)
  idleTimer.unref?.()
}

async function releaseSessions(): Promise<void> {
  clearIdleTimer()
  await humanAdapter.dispose()
}

export async function analyzeImageInWorker(
  req: WorkerAnalyzeRequest
): Promise<WorkerAnalyzeResult> {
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
          errorMessage: 'Image dimensions or channels cannot be analyzed.'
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
  let queue: Promise<void> = Promise.resolve()
  parentPort.on('message', (msg: WorkerIncomingMessage) => {
    queue = queue
      .then(async () => {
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
