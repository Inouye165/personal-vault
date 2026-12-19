import { useState, type ReactElement, type RefObject } from 'react'
import { Check, Copy, Download, Eye, EyeOff, KeyRound, RefreshCw, ShieldAlert } from 'lucide-react'
import { HelpPill } from '../HelpPill'
import {
  formatBackupError,
  generateReadableRecoveryKey,
  getGeneratedKeyTypoHint
} from './backup-utils'

export interface RecoveryKeySetupCardProps {
  readonly isFirstTime: boolean
  readonly destinationName: string
  readonly recoverySecret: string
  readonly recoverySecretConfirm: string
  readonly keySavedAck: boolean
  readonly isBusy: boolean
  readonly onChangeSecret: (next: string) => void
  readonly onChangeConfirm: (next: string) => void
  readonly onChangeSavedAck: (next: boolean) => void
  readonly onSavedFile?: (filePath: string) => void
  readonly onError?: (msg: string) => void
  readonly testIdPrefix?: string
  readonly secretInputRef?: RefObject<HTMLInputElement | null>
  readonly confirmInputRef?: RefObject<HTMLInputElement | null>
  readonly ackCheckboxRef?: RefObject<HTMLInputElement | null>
}

export function RecoveryKeySetupCard({
  isFirstTime,
  destinationName,
  recoverySecret,
  recoverySecretConfirm,
  keySavedAck,
  isBusy,
  onChangeSecret,
  onChangeConfirm,
  onChangeSavedAck,
  onSavedFile,
  onError,
  secretInputRef,
  confirmInputRef,
  ackCheckboxRef
}: RecoveryKeySetupCardProps): ReactElement {
  const [copied, setCopied] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [savingFile, setSavingFile] = useState(false)
  const [savedPath, setSavedPath] = useState<string | null>(null)
  const [saveWarning, setSaveWarning] = useState<string | null>(null)

  const typoHint = getGeneratedKeyTypoHint(recoverySecret)

  const handleGenerate = (): void => {
    const generated = generateReadableRecoveryKey()
    onChangeSecret(generated)
    onChangeConfirm(generated)
    onChangeSavedAck(false)
    setCopied(false)
    setSavedPath(null)
    setSaveWarning(null)
  }

  const handleCopy = async (): Promise<void> => {
    if (!recoverySecret.trim()) return
    try {
      await navigator.clipboard.writeText(recoverySecret.trim())
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    } catch {
      onError?.('Could not copy the recovery key automatically. Select it and press Ctrl+C.')
    }
  }

  const handleSaveToFile = async (): Promise<void> => {
    if (!recoverySecret.trim() || savingFile) return
    if (typeof window.api?.saveBackupRecoveryKeyFile !== 'function') {
      onError?.('Saving a recovery key file is not available in this window.')
      return
    }
    setSavingFile(true)
    setSaveWarning(null)
    try {
      const res = await window.api.saveBackupRecoveryKeyFile({
        recoveryKey: recoverySecret.trim(),
        destinationName: destinationName.trim() || undefined
      })
      if (res.canceled) {
        if (res.warnings?.includes('scanned_folder')) {
          setSaveWarning(
            'Choose a folder outside your scanned photo and document folders so your recovery key is never backed up alongside your encrypted files.'
          )
        } else if (res.warnings?.includes('file_already_exists')) {
          setSaveWarning(
            'A file with that name already exists. Choose a new filename so nothing is overwritten.'
          )
        }
        return
      }
      if (res.filePath) {
        setSavedPath(res.filePath)
        onSavedFile?.(res.filePath)
        if (res.warnings?.includes('temporary_location')) {
          setSaveWarning(
            'This key was saved to a temporary folder that may be cleared later. Move a copy to a safe place outside this computer.'
          )
        } else if (res.warnings?.includes('same_computer')) {
          setSaveWarning(
            'Saved on this computer. Also keep a copy somewhere separate (such as a password manager, printed sheet, or another drive).'
          )
        }
      }
    } catch (err) {
      onError?.(formatBackupError(err).message)
    } finally {
      setSavingFile(false)
    }
  }

  return (
    <div
      className="backup-key-setup-card"
      data-testid="backup-recovery-key-setup"
      aria-label="Recovery key setup"
    >
      <div className="backup-key-setup-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <KeyRound size={17} aria-hidden="true" />
          <strong>{isFirstTime ? 'Create your recovery key' : 'Enter your recovery key'}</strong>
          <HelpPill
            term="recovery key"
            explanation="Your recovery key locks and unlocks your backup so only you can open it. Personal Vault never stores this key online and cannot reset it for you."
          />
        </div>
        {isFirstTime && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="backup-toggle-key-visibility-btn"
              disabled={isBusy}
              onClick={() => setShowKey((prev) => !prev)}
            >
              {showKey ? (
                <EyeOff size={13} aria-hidden="true" />
              ) : (
                <Eye size={13} aria-hidden="true" />
              )}
              <span>{showKey ? 'Hide key' : 'Show key'}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="backup-generate-key-btn"
              disabled={isBusy}
              onClick={handleGenerate}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>Generate key</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="backup-copy-key-btn"
              disabled={isBusy || !recoverySecret.trim()}
              onClick={() => void handleCopy()}
            >
              {copied ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              <span>{copied ? 'Copied' : 'Copy key'}</span>
            </button>
            {typeof window.api?.saveBackupRecoveryKeyFile === 'function' && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="backup-save-key-file-btn"
                disabled={isBusy || savingFile || !recoverySecret.trim()}
                onClick={() => void handleSaveToFile()}
              >
                <Download size={13} aria-hidden="true" />
                <span>{savingFile ? 'Saving…' : 'Save key file'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {isFirstTime ? (
        <ul className="backup-key-explain-list">
          <li>
            <strong>Why you need it:</strong> It locks your backup so your private photos and
            documents stay unreadable to anyone else.
          </li>
          <li>
            <strong>When you will need it:</strong> Whenever you restore your library on a new or
            replacement computer.
          </li>
          <li>
            <strong>If it is lost:</strong> Nobody — not even Personal Vault — can unlock this
            backup without it.
          </li>
          <li>
            <strong>Where to keep it:</strong> Save it in a password manager, on paper in a safe
            place, or on a separate drive.
          </li>
        </ul>
      ) : (
        <p className="backup-key-explain-sub">
          Use the same recovery key you created for this backup location. Recovery keys are kept
          only in memory for this session and are never logged.
        </p>
      )}

      {isFirstTime ? (
        <div className="backup-key-inputs">
          <label className="backup-key-field">
            <span>Recovery key</span>
            <input
              ref={secretInputRef}
              type={showKey ? 'text' : 'password'}
              autoComplete="new-password"
              data-testid="backup-recovery-secret-input"
              value={recoverySecret}
              onChange={(e) => {
                onChangeSecret(e.target.value)
                onChangeSavedAck(false)
                setSavedPath(null)
              }}
              placeholder="Generate a key or enter a strong passphrase"
            />
          </label>
          <label className="backup-key-field">
            <span>Confirm recovery key</span>
            <input
              ref={confirmInputRef}
              type={showKey ? 'text' : 'password'}
              autoComplete="new-password"
              data-testid="backup-recovery-secret-confirm-input"
              value={recoverySecretConfirm}
              onChange={(e) => onChangeConfirm(e.target.value)}
              placeholder="Re-enter your recovery key"
            />
          </label>
        </div>
      ) : (
        <label className="backup-key-field">
          <span>Recovery key</span>
          <input
            ref={secretInputRef}
            type="password"
            autoComplete="current-password"
            data-testid="backup-recovery-secret-input"
            value={recoverySecret}
            onChange={(e) => onChangeSecret(e.target.value)}
            placeholder="Enter the recovery key for this backup"
          />
        </label>
      )}

      {typoHint && (
        <p className="backup-key-hint" role="note">
          {typoHint}
        </p>
      )}

      {savedPath && (
        <div className="backup-key-saved-note" role="status" data-testid="backup-key-saved-path">
          <span>Recovery key file saved to: </span>
          <code>{savedPath}</code>
        </div>
      )}

      {saveWarning && (
        <div className="notice backup-callout backup-callout-warning" role="note">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>{saveWarning}</span>
        </div>
      )}

      {isFirstTime && (
        <label className="backup-key-confirm-check">
          <input
            ref={ackCheckboxRef}
            type="checkbox"
            data-testid="backup-recovery-key-saved-checkbox"
            checked={keySavedAck}
            onChange={(e) => onChangeSavedAck(e.target.checked)}
          />
          <span>
            I saved my recovery key in a safe place outside my photo folders and understand it
            cannot be recovered if lost.
          </span>
        </label>
      )}
    </div>
  )
}
