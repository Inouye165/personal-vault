import type { ReactElement } from 'react'
import type {
  NavigationTab,
  PhotoItem,
  VaultStatus
} from '../../../../shared/validation/ipc-schemas'
import type { ScanSearchPreparationState } from '../../hooks/useScanSearchPreparation'
import type { AppPreferencesState } from '../../hooks/useAppPreferences'
import type { ScanJobsPanelProps } from '../ScanJobsPanel'
import { AllItemsLibraryPanel } from '../AllItemsLibraryPanel'
import type { UnifiedViewMode } from '../../hooks/useUnifiedSearch'

export interface HomePanelProps {
  readonly vaultStatus: VaultStatus
  readonly scanJobs: ScanJobsPanelProps
  readonly queuedSearchMessage?: string | null
  readonly searchPrep: ScanSearchPreparationState
  readonly preferences: AppPreferencesState
  readonly searchQuery: string
  readonly onSearchChange: (q: string) => void
  readonly onSearchSubmit: (q: string) => void
  readonly onPickPhotoFromComputer: () => void
  readonly onOpenLibraryPhotoPicker: () => void
  readonly onNavigateTab: (tab: NavigationTab) => void
  readonly onOpenIdentityGallery: (identityId: string) => void
  readonly onOpenBackupRestore: () => void
  readonly onBrowseAllFiles: () => void
  readonly onFindSimilarPhoto: (photo: PhotoItem) => void
  readonly onDismissPrepBanner: () => void
  readonly viewMode: UnifiedViewMode
  readonly onSetViewMode: (mode: UnifiedViewMode) => void
  readonly isBackgroundHidden?: boolean
  readonly peopleDataVersion?: number
  readonly favoritesDataVersion?: number
  readonly collectionsDataVersion?: number
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: () => void
}

/**
 * Increment 1 shell placeholder delegating to AllItemsLibraryPanel until
 * Increment 3 replaces it with the full modular Home landing page.
 */
export function HomePanel({
  vaultStatus,
  scanJobs,
  queuedSearchMessage,
  searchPrep,
  viewMode,
  onSetViewMode,
  isBackgroundHidden,
  onFindSimilarPhoto,
  onDismissPrepBanner
}: HomePanelProps): ReactElement {
  return (
    <div className="home-panel-shell" data-testid="home-panel">
      <AllItemsLibraryPanel
        vaultStatus={vaultStatus}
        scanJobs={scanJobs}
        queuedSearchMessage={queuedSearchMessage}
        searchPrep={searchPrep}
        viewMode={viewMode}
        onSetViewMode={onSetViewMode}
        isBackgroundHidden={isBackgroundHidden}
        onFindSimilarPhoto={onFindSimilarPhoto}
        onDismissPrepBanner={onDismissPrepBanner}
      />
    </div>
  )
}
