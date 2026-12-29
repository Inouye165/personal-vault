import { useState, type ReactElement } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  FolderOpen,
  FolderPlus,
  Sparkles,
  Trash2
} from 'lucide-react'
import type { TestModePreviewImportResponse } from '../../../../shared/validation/ipc-schemas'
import { formatApproxSize, formatCount } from '../../utils/feature-status'

export interface ChooseFoldersStepProps {
  readonly isTestMode: boolean
  readonly sampleFolderPath: string | null
  readonly selectedRoots: readonly string[]
  readonly actionError: string | null
  readonly onSelectRoots: () => Promise<boolean>
  readonly onAddExplicitRoot: (rootPath: string) => void
  readonly onRemoveRoot: (rootPath: string) => void
  readonly onBack: () => void
  readonly onContinue: () => void
}

function getFolderDisplayName(fullPath: string): string {
  const trimmed = fullPath.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]+/)
  return parts[parts.length - 1] || fullPath
}

export function ChooseFoldersStep({
  isTestMode,
  sampleFolderPath,
  selectedRoots,
  actionError,
  onSelectRoots,
  onAddExplicitRoot,
  onRemoveRoot,
  onBack,
  onContinue
}: ChooseFoldersStepProps): ReactElement {
  const [testPreview, setTestPreview] = useState<TestModePreviewImportResponse | null>(null)
  const [testImportBusy, setTestImportBusy] = useState(false)
  const [testImportNotice, setTestImportNotice] = useState<string | null>(null)
  const [testImportError, setTestImportError] = useState<string | null>(null)

  const handleUseSampleFolder = async () => {
    setTestImportError(null)
    setTestImportNotice(null)
    if (sampleFolderPath) {
      onAddExplicitRoot(sampleFolderPath)
      return
    }
    if (typeof window.api?.getTestModeSampleFolder !== 'function') return
    try {
      const info = await window.api.getTestModeSampleFolder()
      if (info.available && info.sampleDir) {
        onAddExplicitRoot(info.sampleDir)
      } else {
        setTestImportError('Sample photos folder is not available in this test environment.')
      }
    } catch (err) {
      setTestImportError(err instanceof Error ? err.message : 'Could not locate sample folder.')
    }
  }

  const handlePickExternalTestFolder = async () => {
    if (typeof window.api?.previewTestModeExternalImport !== 'function') return
    setTestImportError(null)
    setTestImportNotice(null)
    setTestImportBusy(true)
    try {
      const preview = await window.api.previewTestModeExternalImport()
      if (preview.cancelled) return
      if (preview.error) {
        setTestImportError(preview.error)
        return
      }
      setTestPreview(preview)
    } catch (err) {
      setTestImportError(err instanceof Error ? err.message : 'Could not inspect that folder.')
    } finally {
      setTestImportBusy(false)
    }
  }

  const handleConfirmExternalTestCopy = async () => {
    if (!testPreview?.sourcePath || typeof window.api?.copyTestModeExternalImport !== 'function') {
      return
    }
    setTestImportBusy(true)
    setTestImportError(null)
    try {
      const res = await window.api.copyTestModeExternalImport({
        sourcePath: testPreview.sourcePath,
        confirmed: true
      })
      if (!res.success || !res.destinationDir) {
        setTestImportError(res.error ?? 'Could not copy test files.')
        return
      }
      onAddExplicitRoot(res.destinationDir)
      setTestPreview(null)
      setTestImportNotice(
        `Copied ${formatCount(res.copiedCount, 'file')} safely into the test environment (${formatCount(res.verifiedHashesCount, 'verified copy', 'verified copies')}). Originals were not changed.`
      )
    } catch (err) {
      setTestImportError(err instanceof Error ? err.message : 'Could not copy test files.')
    } finally {
      setTestImportBusy(false)
    }
  }

  return (
    <div className="onboarding-card" data-testid="onboarding-folders">
      <div className="onboarding-step-header">
        <h2 className="onboarding-title">Choose your folders</h2>
        <p className="onboarding-lead">
          Personal Vault will look through these folders for photos, videos and documents. Your
          originals will stay where they are.
        </p>
      </div>

      {isTestMode && (
        <div className="onboarding-test-helper" data-testid="onboarding-test-helper">
          <div className="onboarding-test-helper-main">
            <Sparkles size={16} aria-hidden="true" />
            <span>
              <strong>Test environment:</strong> Use the supplied sample library or bring copies of
              your own test files without touching real folders.
            </span>
          </div>
          <div className="onboarding-test-helper-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="onboarding-use-sample-folder-btn"
              onClick={() => void handleUseSampleFolder()}
            >
              Use sample photos and documents
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="onboarding-add-test-files-btn"
              disabled={testImportBusy}
              onClick={() => void handlePickExternalTestFolder()}
            >
              Add test files
            </button>
          </div>
        </div>
      )}

      {testPreview && (
        <div className="onboarding-callout onboarding-callout--confirm" role="region">
          <p>
            <strong>Copy {testPreview.folderName} into this test environment?</strong>
            <br />
            {formatCount(testPreview.supportedCount, 'supported file')} (
            {formatApproxSize(testPreview.totalBytes)}) will be copied into the isolated test folder
            and checked before scanning. Your original files will stay untouched.
          </p>
          <div className="onboarding-inline-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="onboarding-confirm-test-copy-btn"
              disabled={testImportBusy}
              onClick={() => void handleConfirmExternalTestCopy()}
            >
              {testImportBusy ? 'Copying…' : 'Copy and add folder'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={testImportBusy}
              onClick={() => setTestPreview(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {testImportNotice && (
        <p className="onboarding-callout onboarding-callout--ok" role="status">
          {testImportNotice}
        </p>
      )}

      {(actionError || testImportError) && (
        <div
          className="onboarding-callout onboarding-callout--warn"
          role="alert"
          data-testid="onboarding-folder-error"
        >
          <AlertCircle size={16} aria-hidden="true" />
          <div>
            <span>{actionError ?? testImportError}</span>
            {actionError && (
              <div className="onboarding-inline-actions" style={{ marginTop: '8px' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="onboarding-error-choose-folder-btn"
                  onClick={() => void onSelectRoots()}
                >
                  Choose another folder
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {selectedRoots.length === 0 ? (
        <div className="onboarding-empty-folders">
          <FolderOpen size={30} aria-hidden="true" />
          <p>No folders selected yet.</p>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="onboarding-pick-folder-btn"
            onClick={() => void onSelectRoots()}
          >
            <FolderPlus size={16} aria-hidden="true" />
            <span>Choose a folder</span>
          </button>
        </div>
      ) : (
        <div className="onboarding-folder-list-wrap">
          <ul className="onboarding-folder-list" aria-label="Selected folders">
            {selectedRoots.map((rootPath) => {
              const name = getFolderDisplayName(rootPath)
              return (
                <li key={rootPath} className="onboarding-folder-row">
                  <div className="onboarding-folder-icon" aria-hidden="true">
                    <FolderOpen size={18} />
                  </div>
                  <div className="onboarding-folder-text">
                    <strong>{name}</strong>
                    <span title={rootPath}>{rootPath}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm onboarding-remove-btn"
                    data-testid={`onboarding-remove-folder-${name}`}
                    aria-label={`Remove ${name} from selection (does not delete any files)`}
                    onClick={() => onRemoveRoot(rootPath)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>Remove</span>
                  </button>
                </li>
              )
            })}
          </ul>
          <p className="onboarding-microcopy">
            Removing a folder here only removes it from this list — your files are never deleted.
          </p>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="onboarding-add-another-folder-btn"
            onClick={() => void onSelectRoots()}
          >
            <FolderPlus size={15} aria-hidden="true" />
            <span>Add another folder</span>
          </button>
        </div>
      )}

      <div className="onboarding-nav-bar">
        <button
          type="button"
          className="btn btn-secondary"
          data-testid="onboarding-back-btn"
          onClick={onBack}
        >
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Back</span>
        </button>
        <button
          type="button"
          className="btn btn-primary"
          data-testid="onboarding-continue-btn"
          disabled={selectedRoots.length === 0}
          title={selectedRoots.length === 0 ? 'Choose at least one folder to continue' : undefined}
          onClick={onContinue}
        >
          <span>Continue</span>
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
      {selectedRoots.length === 0 && (
        <p className="onboarding-microcopy" style={{ textAlign: 'right', marginTop: '-6px' }}>
          Choose at least one folder to continue.
        </p>
      )}
    </div>
  )
}
