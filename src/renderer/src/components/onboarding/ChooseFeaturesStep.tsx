import type { ReactElement } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  FileSearch,
  ScanText,
  ShieldCheck,
  Sparkles,
  Users
} from 'lucide-react'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import { formatApproxSize } from '../../utils/feature-status'

export interface FeatureSelection {
  readonly photoSearch: boolean
  readonly peoplePets: boolean
  readonly documentSearch: boolean
  readonly scannedOcr: boolean
}

export interface ChooseFeaturesStepProps {
  readonly selection: FeatureSelection
  readonly featureReadiness: FeatureReadinessState
  readonly onChange: (next: FeatureSelection) => void
  readonly onBack: () => void
  readonly onContinue: () => void
  readonly onSkip: () => void
}

const FEATURE_META: readonly {
  readonly key: keyof FeatureSelection
  readonly title: string
  readonly description: string
  readonly icon: ReactElement
}[] = [
  {
    key: 'photoSearch',
    title: 'Find photos by description',
    description: 'Search for things like dogs, beaches or birthday parties.',
    icon: <Sparkles size={20} aria-hidden="true" />
  },
  {
    key: 'peoplePets',
    title: 'Recognize people and pets',
    description: 'Group photos of the same person or pet so you can find them again.',
    icon: <Users size={20} aria-hidden="true" />
  },
  {
    key: 'documentSearch',
    title: 'Search inside documents',
    description: 'Find documents using words and ideas they contain.',
    icon: <FileSearch size={20} aria-hidden="true" />
  },
  {
    key: 'scannedOcr',
    title: 'Read text in scanned documents',
    description: 'Find words in scanned pages and pictures of documents.',
    icon: <ScanText size={20} aria-hidden="true" />
  }
]

export function ChooseFeaturesStep({
  selection,
  featureReadiness,
  onChange,
  onBack,
  onContinue,
  onSkip
}: ChooseFeaturesStepProps): ReactElement {
  const remainingBytes = featureReadiness.remainingDownloadBytesFor(selection)
  const anySelected =
    selection.photoSearch ||
    selection.peoplePets ||
    selection.documentSearch ||
    selection.scannedOcr

  return (
    <div className="onboarding-card onboarding-card--wide" data-testid="onboarding-features">
      <div className="onboarding-step-header">
        <h2 className="onboarding-title">Make your library easier to explore</h2>
        <p className="onboarding-lead">
          Choose any optional helpers you&apos;d like. You can change these anytime in Settings.
        </p>
      </div>

      <div className="onboarding-feature-grid" role="group" aria-label="Optional features">
        {FEATURE_META.map((item) => {
          const info = featureReadiness.features[item.key]
          const checked = selection[item.key]
          const sizeText = info.modelInstalled
            ? 'Ready on this computer'
            : `${formatApproxSize(info.requiredBytes)} one-time download`
          return (
            <label
              key={item.key}
              className={`onboarding-feature-card${checked ? ' is-selected' : ''}`}
              data-testid={`onboarding-feature-${item.key}`}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange({ ...selection, [item.key]: e.target.checked })}
              />
              <span className="onboarding-feature-icon">{item.icon}</span>
              <span className="onboarding-feature-body">
                <strong>{item.title}</strong>
                <span className="onboarding-feature-desc">{item.description}</span>
                <span
                  className={`onboarding-feature-size${info.modelInstalled ? ' is-ready' : ''}`}
                >
                  {sizeText}
                </span>
              </span>
            </label>
          )
        })}
      </div>

      <div className="onboarding-privacy-note">
        <ShieldCheck size={16} aria-hidden="true" />
        <span>
          All analysis happens privately on your computer. Your photos and documents are never sent
          anywhere.
          {anySelected && remainingBytes > 0
            ? ` Estimated download: ${formatApproxSize(remainingBytes)}.`
            : anySelected
              ? ' Everything you selected is already ready on this computer — no download needed.'
              : ''}
        </span>
      </div>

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
        <div className="onboarding-nav-right">
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="onboarding-skip-features-btn"
            onClick={onSkip}
          >
            Skip for now
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="onboarding-continue-btn"
            onClick={onContinue}
          >
            <span>Continue</span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}
