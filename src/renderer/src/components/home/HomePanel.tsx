import { useCallback, useState, type ReactElement, type RefObject } from 'react'
import { AlertTriangle, FolderPlus, Loader2, ShieldAlert } from 'lucide-react'
import type {
  HomeMediaSort,
  HomeMemoryCardDto,
  HomeSuggestionDto
} from '../../../../shared/validation/home-ipc-schemas'
import type {
  NavigationTab,
  PhotoItem,
  VaultStatus
} from '../../../../shared/validation/ipc-schemas'
import type { AppPreferencesState } from '../../hooks/useAppPreferences'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import type { UnifiedViewMode } from '../../hooks/useUnifiedSearch'
import { useHomeData } from '../../hooks/useHomeData'
import { type ScanJobsPanelProps } from '../ScanJobsPanel'
import { FeatureStatusBanner } from '../FeatureStatusBanner'
import { MediaViewerModal } from '../MediaViewerModal'
import { HomeSearchBar } from './HomeSearchBar'
import { HomePeopleRow } from './HomePeopleRow'
import { HomeRecentMediaGrid } from './HomeRecentMediaGrid'
import { HomeMemoriesSection } from './HomeMemoriesSection'
import { MemoryGalleryView } from './MemoryGalleryView'
import { HomeRecentDocumentsSection } from './HomeRecentDocumentsSection'
import { HomeSuggestionsSection } from './HomeSuggestionsSection'
import { HomeBackupStatusBar } from './HomeBackupStatusBar'

export interface HomePanelProps {
  readonly vaultStatus: VaultStatus
  readonly scanJobs: ScanJobsPanelProps
  readonly queuedSearchMessage?: string | null
  readonly featureReadiness?: FeatureReadinessState
  readonly preferences: AppPreferencesState
  readonly searchQuery: string
  readonly searchInputRef?: RefObject<HTMLInputElement | null>
  readonly onSearchChange: (q: string) => void
  readonly onSearchSubmit: (q: string) => void
  readonly onPickPhotoFromComputer: () => void
  readonly onOpenLibraryPhotoPicker: () => void
  readonly onNavigateTab: (tab: NavigationTab) => void
  readonly onOpenIdentityGallery: (identityId: string) => void
  readonly onOpenBackupRestore: () => void
  readonly onBrowseAllFiles: () => void
  readonly onFindSimilarPhoto: (photo: PhotoItem) => void
  readonly viewMode?: UnifiedViewMode
  readonly onSetViewMode?: (mode: UnifiedViewMode) => void
  readonly isBackgroundHidden?: boolean
  readonly peopleDataVersion?: number
  readonly favoritesDataVersion?: number
  readonly collectionsDataVersion?: number
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: () => void
}

export function HomePanel({
  vaultStatus,
  scanJobs,
  queuedSearchMessage,
  featureReadiness,
  preferences,
  searchQuery,
  searchInputRef,
  onSearchChange,
  onSearchSubmit,
  onPickPhotoFromComputer,
  onOpenLibraryPhotoPicker,
  onNavigateTab,
  onOpenIdentityGallery,
  onOpenBackupRestore,
  onBrowseAllFiles,
  onFindSimilarPhoto,
  isBackgroundHidden = false,
  peopleDataVersion,
  favoritesDataVersion,
  collectionsDataVersion,
  onPeopleUpdated,
  onFavoriteUpdated
}: HomePanelProps): ReactElement {
  const [mediaSort, setMediaSort] = useState<HomeMediaSort>('recently_added')
  const { overview, secondary, loadingOverview, error, refreshAll, dismissMemory } = useHomeData({
    sourceCount: vaultStatus.sourceCount,
    itemCount: vaultStatus.itemCount,
    mediaSort,
    peopleDataVersion,
    favoritesDataVersion,
    collectionsDataVersion
  })

  const [activeMemory, setActiveMemory] = useState<HomeMemoryCardDto | null>(null)
  const [viewerState, setViewerState] = useState<{
    readonly items: readonly PhotoItem[]
    readonly index: number
  } | null>(null)

  const handleToggleFavorite = useCallback(
    async (item: PhotoItem) => {
      if (typeof window.api?.setPhotoFavorite !== 'function') return
      const next = !item.isFavorite
      try {
        await window.api.setPhotoFavorite({ fileLocationId: item.id, isFavorite: next })
        onFavoriteUpdated?.()
        setViewerState((prev) =>
          prev
            ? {
                ...prev,
                items: prev.items.map((p) => (p.id === item.id ? { ...p, isFavorite: next } : p))
              }
            : prev
        )
        refreshAll()
      } catch {
        // leave current state unchanged on failure
      }
    },
    [onFavoriteUpdated, refreshAll]
  )

  const handleSuggestionAction = (suggestion: HomeSuggestionDto) => {
    switch (suggestion.kind) {
      case 'unavailable_source':
        onNavigateTab('settings')
        break
      case 'backup_attention':
      case 'backup_unprotected':
        onOpenBackupRestore()
        break
      case 'review_people_matches':
      case 'name_discovered_people':
      case 'unprocessed_media':
        onNavigateTab('people')
        break
      case 'finish_search_setup':
        onNavigateTab('settings')
        break
    }
  }

  const smartSearchAvailable =
    featureReadiness?.features.photoSearch.status === 'available' ||
    featureReadiness?.features.documentSearch.status === 'available'
  const searchHintText = smartSearchAvailable
    ? 'Try a name, a place or a description.'
    : 'Search by filename, date or name.'

  const isActiveScan = scanJobs.job?.status === 'running'
  const isPeopleRunning =
    featureReadiness?.features.peoplePets.status === 'preparing' ||
    featureReadiness?.features.peoplePets.status === 'downloading'

  if (
    !loadingOverview &&
    overview?.libraryState === 'empty' &&
    !isActiveScan &&
    vaultStatus.itemCount === 0 &&
    (overview?.recentMedia.totalMediaCount ?? 0) === 0
  ) {
    return (
      <section className="home-empty-welcome" data-testid="home-panel">
        <div className="home-empty-card">
          <h2 className="home-empty-title">Welcome to Personal Vault</h2>
          <p className="home-empty-subtitle">
            Find, organize and enjoy your photos, videos and documents in one private place. Your
            original files stay unchanged.
          </p>
          <div className="home-empty-actions">
            <button
              type="button"
              className="btn btn-primary"
              data-testid="home-empty-add-btn"
              onClick={() => scanJobs.onSelectRoots()}
            >
              <FolderPlus size={16} aria-hidden="true" />
              <span>Add photos and documents</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="home-empty-restore-btn"
              onClick={onOpenBackupRestore}
            >
              Restore from a backup
            </button>
          </div>
        </div>
      </section>
    )
  }

  const isBackupCritical = overview?.backupStatus.state === 'needs_attention'

  return (
    <div className="home-page" data-testid="home-panel">
      {!activeMemory ? (
        <>
          <HomeSearchBar
            searchQuery={searchQuery}
            searchInputRef={searchInputRef}
            placeholder="Search your library"
            hintText={searchHintText}
            onSearchChange={onSearchChange}
            onSearchSubmit={onSearchSubmit}
            onClearSearch={() => onSearchChange('')}
            onSelectIdentity={onOpenIdentityGallery}
            onPickPhotoFromComputer={onPickPhotoFromComputer}
            onOpenLibraryPhotoPicker={onOpenLibraryPhotoPicker}
          />

          {queuedSearchMessage && (
            <div className="notice home-inline-notice" role="status">
              <span>{queuedSearchMessage}</span>
            </div>
          )}

          {featureReadiness && (
            <FeatureStatusBanner
              items={featureReadiness.featureList}
              onRetryAll={() => void featureReadiness.retryAllFailed()}
              testId="home-feature-status-banner"
            />
          )}

          {isActiveScan && scanJobs.job && (
            <div className="home-state-strip" role="status" data-testid="home-scanning-strip">
              <Loader2 size={15} className="spin" aria-hidden="true" />
              <span>
                Looking through your folders ({scanJobs.job.discoveredCount} found so far). You can
                keep browsing while this finishes.
              </span>
            </div>
          )}

          {overview?.libraryState === 'recovered' && (
            <div
              className="home-state-strip home-state-strip--recovered"
              role="status"
              data-testid="home-recovered-strip"
            >
              <ShieldAlert size={16} aria-hidden="true" />
              <span>
                This library was restored from a vault or backup. Check Backup &amp; Restore before
                adding new backup locations.
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onOpenBackupRestore}
              >
                Open Backup &amp; Restore
              </button>
            </div>
          )}

          {overview && isBackupCritical && (
            <HomeBackupStatusBar
              backupStatus={overview.backupStatus}
              onOpenBackupRestore={onOpenBackupRestore}
            />
          )}

          {overview && overview.unavailableSources.length > 0 && (
            <div
              className="home-state-strip home-state-strip--warn"
              role="status"
              data-testid="home-unavailable-sources-strip"
            >
              <AlertTriangle size={16} aria-hidden="true" />
              <span>
                {overview.unavailableSources.length}{' '}
                {overview.unavailableSources.length === 1 ? 'folder is' : 'folders are'} offline
                right now. Your saved items stay browsable.
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onNavigateTab('settings')}
              >
                Check folders
              </button>
            </div>
          )}

          {error && (
            <div className="notice notice-error" role="alert">
              <span>{error}</span>
            </div>
          )}

          {loadingOverview && !overview ? (
            <div className="home-loading-state" role="status">
              <Loader2 size={18} className="spin" aria-hidden="true" />
              <span>Loading your library…</span>
            </div>
          ) : (
            overview && (
              <>
                <HomePeopleRow
                  peopleRow={{
                    ...overview.peopleRow,
                    recognitionEnabled:
                      overview.peopleRow.recognitionEnabled ||
                      Boolean(featureReadiness?.preferences.peoplePetsEnabled)
                  }}
                  isRecognitionRunning={isPeopleRunning}
                  onSelectIdentity={onOpenIdentityGallery}
                  onSeeAllPeople={() => onNavigateTab('people')}
                />

                <HomeRecentMediaGrid
                  recentMedia={overview.recentMedia}
                  mediaSort={mediaSort}
                  onChangeSort={setMediaSort}
                  onOpenPhotoViewer={(items, index) => setViewerState({ items, index })}
                  onToggleFavorite={(item) => void handleToggleFavorite(item)}
                  onSeeAllPhotos={() => onNavigateTab('photos')}
                />

                {secondary && (
                  <>
                    <HomeMemoriesSection
                      memories={secondary.memories}
                      showMemories={preferences.showMemoriesOnHome}
                      onOpenMemory={(mem) => setActiveMemory(mem)}
                      onDismissMemory={(key) => void dismissMemory(key)}
                    />

                    <HomeRecentDocumentsSection
                      documents={secondary.recentDocuments}
                      totalDocumentCount={secondary.totalDocumentCount}
                      showSection={preferences.showRecentDocumentsOnHome}
                      showPreviews={preferences.showDocumentPreviewsOnHome}
                      onSeeAllDocuments={() => onNavigateTab('documents')}
                    />
                  </>
                )}

                <HomeSuggestionsSection
                  suggestions={overview.suggestions}
                  dismissedSuggestionIds={preferences.dismissedSuggestions}
                  onAction={handleSuggestionAction}
                  onDismiss={preferences.dismissSuggestion}
                />

                {!isBackupCritical && (
                  <HomeBackupStatusBar
                    backupStatus={overview.backupStatus}
                    onOpenBackupRestore={onOpenBackupRestore}
                  />
                )}
              </>
            )
          )}
        </>
      ) : (
        <MemoryGalleryView
          memory={activeMemory}
          onBack={() => setActiveMemory(null)}
          onOpenPhotoViewer={(items, index) => setViewerState({ items, index })}
          onToggleFavorite={(item) => void handleToggleFavorite(item)}
        />
      )}

      <MediaViewerModal
        open={Boolean(viewerState) && !isBackgroundHidden}
        items={viewerState?.items ?? []}
        getItemAtIndex={(idx) => viewerState?.items[idx]}
        totalCount={viewerState?.items.length ?? 0}
        currentIndex={viewerState?.index ?? null}
        onNavigate={(nextIndex) =>
          setViewerState((prev) => (prev ? { ...prev, index: nextIndex } : prev))
        }
        onClose={() => setViewerState(null)}
        onOpenDetails={() => {
          setViewerState(null)
          onBrowseAllFiles()
        }}
        onFindSimilar={onFindSimilarPhoto}
        onSelectIdentity={(identityId) => onOpenIdentityGallery(identityId)}
        onPeopleUpdated={() => {
          onPeopleUpdated?.()
          refreshAll()
        }}
        onFavoriteUpdated={(id, isFavorite) => {
          setViewerState((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.map((it) => (it.id === id ? { ...it, isFavorite } : it))
                }
              : prev
          )
          onFavoriteUpdated?.()
          refreshAll()
        }}
      />
    </div>
  )
}
