import type { ReactElement } from 'react'
import { FolderOpen, Play, RefreshCw, X } from 'lucide-react'
import { useDocuments } from '../hooks/useDocuments'

export interface DocumentMaintenancePanelProps {
  readonly onClose?: () => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function DocumentMaintenancePanel({ onClose }: DocumentMaintenancePanelProps): ReactElement {
  const docs = useDocuments()
  const ocrModel = docs.ocrModelStatus
  const docSemModel = docs.docSemanticModelStatus
  const ocrProgress = docs.ocrProgress
  const docSemProgress = docs.docSemanticProgress
  const docSemCoverage = docSemProgress?.coverage
  const progress = docs.extractionProgress

  const isOcrModelReady = ocrModel?.state === 'ready'
  const isDocSemModelReady = docSemModel?.state === 'ready'
  const isOcrRunning = ocrProgress?.status === 'running'
  const isDocSemRunning = docSemProgress?.status === 'running'
  const isExtRunning = progress?.status === 'running'

  return (
    <section
      className="semantic-index-panel"
      data-testid="document-maintenance-panel"
      aria-label="Document search and reading model maintenance"
    >
      <div className="semantic-panel-header">
        <div className="semantic-panel-title-row">
          <h3>Document Search &amp; Reading Maintenance</h3>
        </div>
        {onClose && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close Document Maintenance Panel"
          >
            <X size={14} aria-hidden="true" />
            <span>Close</span>
          </button>
        )}
      </div>

      <p className="semantic-panel-scope-note">
        Advanced controls for offline model imports, manual text extraction, OCR, and search index
        rebuilding. Ordinary document browsing prepares new documents automatically once search is
        enabled.
      </p>

      <div className="semantic-panel-grid">
        <div className="semantic-card">
          <div className="semantic-card-header">
            <strong>Text extraction</strong>
            <span className="semantic-meta-tag" data-testid="documents-extraction-progress">
              Status: {progress?.status ?? 'idle'}
            </span>
          </div>
          <div className="semantic-actions-row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="advanced-doc-extract-all-btn"
              disabled={isExtRunning || docs.totalCount === 0}
              onClick={() => void docs.startScopeExtraction('all')}
            >
              <Play size={14} aria-hidden="true" />
              <span>Extract all text</span>
            </button>
          </div>
        </div>

        <div className="semantic-card">
          <div className="semantic-card-header">
            <strong>Document content search model</strong>
            <span className="semantic-meta-tag" data-testid="doc-semantic-model-state-badge">
              {docSemModel ? `${docSemModel.state} (${docSemModel.modelId})` : 'unavailable'}
            </span>
          </div>
          {docSemProgress?.coverageReady && docSemCoverage && (
            <div className="semantic-detail-line" data-testid="doc-semantic-coverage">
              <span>
                {docSemCoverage.indexedDocuments} docs ({docSemCoverage.indexedTracks} tracks) ·{' '}
                {docSemCoverage.unindexedTracks} unindexed
                {docSemCoverage.truncatedTracks > 0
                  ? ` · ${docSemCoverage.truncatedTracks} truncated`
                  : ''}
                {docSemCoverage.staleTracks > 0 ? ` · ${docSemCoverage.staleTracks} stale` : ''}
                {docSemCoverage.corruptChunks > 0
                  ? ` · ${docSemCoverage.corruptChunks} corrupt excluded`
                  : ''}
              </span>
            </div>
          )}
          <div className="semantic-actions-row">
            {!isDocSemModelReady && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="doc-semantic-model-download-btn"
                onClick={() => void docs.downloadDocSemanticModel()}
              >
                Download search model
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="doc-semantic-model-import-btn"
              onClick={() => void docs.importDocSemanticModel()}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>{isDocSemModelReady ? 'Re-import model folder…' : 'Import model folder…'}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="doc-semantic-index-start-btn"
              disabled={!isDocSemModelReady || isDocSemRunning}
              onClick={() => void docs.startDocSemanticIndexing('unindexed_or_stale')}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>Rebuild search index</span>
            </button>
          </div>
        </div>

        <div className="semantic-card">
          <div className="semantic-card-header">
            <strong>Scanned-page reading (OCR)</strong>
            <span className="semantic-meta-tag" data-testid="ocr-model-state-badge">
              {ocrModel
                ? `${ocrModel.state} (${ocrModel.modelId}, ${ocrModel.language}${
                    ocrModel.requiredBytes > 0 ? `, ${formatBytes(ocrModel.requiredBytes)}` : ''
                  })`
                : 'unavailable'}
            </span>
          </div>
          {ocrProgress?.coverageReady && (
            <div className="semantic-detail-line" data-testid="documents-ocr-progress">
              <span>
                {ocrProgress.coverage.ocrNeededDocuments} needing OCR ·{' '}
                {ocrProgress.coverage.extractedDocuments} extracted ·{' '}
                {ocrProgress.coverage.totalDocuments} total
              </span>
            </div>
          )}
          <div className="semantic-actions-row">
            {!isOcrModelReady && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="ocr-model-download-btn"
                onClick={() => void docs.downloadOcrModel()}
              >
                Download OCR files
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="ocr-model-import-btn"
              onClick={() => void docs.importOcrModel()}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>{isOcrModelReady ? 'Re-import OCR model…' : 'Import OCR model…'}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="documents-ocr-scope-btn"
              disabled={!isOcrModelReady || isOcrRunning}
              onClick={() => void docs.startScopeOcr('ocr_needed')}
            >
              <Play size={14} aria-hidden="true" />
              <span>Run OCR</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
