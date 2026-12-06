import { useEffect, useRef, useState } from 'react'
import type { NavigationTab } from '../../../shared/validation/ipc-schemas'
import {
  getDocumentSearchSetupController,
  runAndAwaitTerminal
} from '../hooks/document-search-setup'
import type { ScanSearchOptions } from '../hooks/useScanJobs'
import { useSemanticIndex } from '../hooks/useSemanticIndex'

function PhotoPreparation() {
  const { modelStatus, indexProgress, refreshAll } = useSemanticIndex()
  const [phase, setPhase] = useState<'starting' | 'watching' | 'empty' | 'failed'>('starting')
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const prepare = async () => {
      try {
        const api = window.api
        const photos = await api.getPhotosPage({ offset: 0, limit: 1, mediaKindFilter: 'photo' })
        if (!photos.totalCount) {
          setPhase('empty')
          return
        }

        const currentModel = await api.getSemanticModelStatus()
        const model =
          currentModel.state === 'ready'
            ? currentModel
            : await runAndAwaitTerminal(
                api.onSemanticModelStatus?.bind(api),
                () => api.downloadSemanticModel(),
                (status) => status?.state !== 'installing'
              )
        if (model?.state !== 'ready') {
          setPhase('failed')
          return
        }

        const progress = await api.getSemanticIndexProgress()
        if (progress.status === 'paused') {
          await api.resumeSemanticIndexing()
        } else if (
          progress.status !== 'running' &&
          progress.currentIndexedPhotos < photos.totalCount
        ) {
          await api.startSemanticIndexing()
        }
        await refreshAll()
        setPhase('watching')
      } catch {
        setPhase('failed')
      }
    }
    void prepare()
  }, [refreshAll])

  if (phase === 'empty') return <p>There are no photos to prepare for search.</p>
  if (phase === 'failed' || (phase === 'watching' && indexProgress.status === 'failed')) {
    return <p>Photo search setup needs attention. Open Photos to try again.</p>
  }
  if (phase === 'starting' && modelStatus.state === 'installing') {
    return (
      <div>
        <p>Downloading photo search files…</p>
        {modelStatus.requiredBytes > 0 && (
          <progress
            aria-label="Photo search download"
            max={modelStatus.requiredBytes}
            value={modelStatus.downloadedBytes}
          />
        )}
      </div>
    )
  }
  if (phase === 'starting' || indexProgress.status === 'running') {
    return (
      <div>
        <p>Preparing photos for search…</p>
        {indexProgress.status === 'running' && indexProgress.totalPhotos > 0 && (
          <progress
            aria-label="Preparing photos for search"
            max={indexProgress.totalPhotos}
            value={indexProgress.processedPhotos}
          />
        )}
      </div>
    )
  }
  if (indexProgress.status === 'paused' || indexProgress.status === 'cancelled') {
    return <p>Photo search setup stopped. Open Photos to continue.</p>
  }
  return (
    <p>
      {indexProgress.currentIndexedPhotos} of {indexProgress.totalCatalogPhotos} photos ready for
      content search.
    </p>
  )
}

function DocumentPreparation() {
  const controller = getDocumentSearchSetupController()
  const [status, setStatus] = useState(() => controller.getSnapshot())
  const [phase, setPhase] = useState<'checking' | 'watching' | 'empty' | 'failed'>('checking')
  const started = useRef(false)

  useEffect(() => {
    const unsubscribe = controller.subscribe(setStatus)
    if (!started.current) {
      started.current = true
      void window.api
        .getDocumentsPage({ offset: 0, limit: 1 })
        .then((page) => {
          if (!page.totalCount) {
            setPhase('empty')
            return
          }
          const run = controller.startOrResume({ includeScannedPages: true })
          setPhase('watching')
          return run
        })
        .catch(() => setPhase('failed'))
    }
    return unsubscribe
  }, [controller])

  if (phase === 'empty') return <p>There are no documents to prepare for search.</p>
  if (phase === 'failed' || status.failure)
    return <p>Document search setup needs attention. Open Documents to try again.</p>
  if (phase === 'checking' || status.isRunning) return <p>Preparing document text for search…</p>
  if (status.completedRun) return <p>Document search setup finished. See coverage in Documents.</p>
  return <p>Document search setup stopped. Open Documents to continue.</p>
}

export function ScanSearchPreparation({
  options,
  phase,
  onNavigate,
  onDismiss
}: {
  readonly options: ScanSearchOptions
  readonly phase: 'waiting' | 'ready' | 'stopped'
  readonly onNavigate: (tab: NavigationTab) => void
  readonly onDismiss: () => void
}) {
  const waitingMessage =
    options.photos && options.documents
      ? 'Photo and document search setup will start after the scan.'
      : options.photos
        ? 'Photo search setup will start after the scan.'
        : 'Document search setup will start after the scan.'

  return (
    <section className="backup-restore-step scan-search-preparation" aria-label="Search setup">
      <div role="status">
        {phase === 'waiting' && <p>{waitingMessage}</p>}
        {phase === 'stopped' && <p>Search setup didn’t start because the scan stopped.</p>}
        {phase === 'ready' && options.photos && <PhotoPreparation />}
        {phase === 'ready' && options.documents && <DocumentPreparation />}
      </div>
      <div className="scan-actions-row">
        {phase === 'ready' && options.photos && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onNavigate('photos')}
          >
            Open Photos
          </button>
        )}
        {phase === 'ready' && options.documents && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onNavigate('documents')}
          >
            Open Documents
          </button>
        )}
        {phase !== 'waiting' && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onDismiss}>
            Hide search status
          </button>
        )}
      </div>
    </section>
  )
}
