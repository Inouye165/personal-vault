import type { ReactElement } from 'react'
import { FolderPlus, HardDrive, ShieldCheck } from 'lucide-react'

export interface WelcomeStepProps {
  readonly onGetStarted: () => void
  readonly onRestoreBackup: () => void
  readonly onExploreFirst: () => void
}

export function WelcomeStep({
  onGetStarted,
  onRestoreBackup,
  onExploreFirst
}: WelcomeStepProps): ReactElement {
  return (
    <div className="onboarding-card onboarding-card--welcome" data-testid="onboarding-welcome">
      <div className="onboarding-brand-mark" aria-hidden="true">
        <ShieldCheck size={34} />
      </div>
      <h2 className="onboarding-title">Welcome to Personal Vault</h2>
      <p className="onboarding-lead">
        Find, organize and enjoy your photos, videos and documents in one private place.
      </p>

      <div className="onboarding-actions onboarding-actions--stacked">
        <button
          type="button"
          className="btn btn-primary onboarding-primary-btn"
          data-testid="onboarding-add-btn"
          onClick={onGetStarted}
        >
          <FolderPlus size={18} aria-hidden="true" />
          <span>Add photos and documents</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary onboarding-secondary-btn"
          data-testid="onboarding-restore-btn"
          onClick={onRestoreBackup}
        >
          <HardDrive size={17} aria-hidden="true" />
          <span>Restore from a backup</span>
        </button>
      </div>

      <p className="onboarding-reassurance">
        <ShieldCheck size={15} aria-hidden="true" />
        <span>Your original files stay unchanged.</span>
      </p>

      <div className="onboarding-subtle-footer">
        <button
          type="button"
          className="onboarding-text-btn"
          data-testid="onboarding-explore-first-btn"
          onClick={onExploreFirst}
        >
          Explore first
        </button>
      </div>
    </div>
  )
}
