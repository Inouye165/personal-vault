import { useCallback, useEffect, useRef, useState } from 'react'
import { AllItemsLibraryPanel } from './components/AllItemsLibraryPanel'
import { BackupRestorePanel } from './components/BackupRestorePanel'
import { CollectionsPanel } from './components/CollectionsPanel'
import { DocumentsPanel } from './components/DocumentsPanel'
import { DuplicateReviewPanel } from './components/DuplicateReviewPanel'
import { EmptyState } from './components/EmptyState'
import { FavoritesPanel } from './components/FavoritesPanel'
import { Header } from './components/Header'
import { HomePanel } from './components/home/HomePanel'
import { LibraryPhotoPickerModal } from './components/LibraryPhotoPickerModal'
import { OnboardingFlow } from './components/onboarding/OnboardingFlow'
import { PeoplePetsPanel } from './components/PeoplePetsPanel'
import { PhotosPanel } from './components/PhotosPanel'
import { ScanCompletionCard } from './components/ScanCompletionCard'
import { CompactSearchPrepBanner } from './components/ScanSearchPreparation'
import { SettingsPanel } from './components/SettingsPanel'
import { Sidebar } from './components/Sidebar'
import { TestModeBanner } from './components/TestModeBanner'
import { UnifiedSearchPanel } from './components/UnifiedSearchPanel'
import { UpdateBanner } from './components/UpdateBanner'
import { useAppPreferences, resolveInitialNavigationTab } from './hooks/useAppPreferences'
import { useAppUpdater } from './hooks/useAppUpdater'
import { useFeatureReadiness } from './hooks/useFeatureReadiness'
import { useMediaQuery } from './hooks/useMediaQuery'
import { useScanJobs } from './hooks/useScanJobs'
import { useScanSearchPreparation } from './hooks/useScanSearchPreparation'
import { useTheme } from './hooks/useTheme'
import { useUnifiedActivity } from './hooks/useUnifiedActivity'
import { useUnifiedSearch } from './hooks/useUnifiedSearch'
import { useVaultApi } from './hooks/useVaultApi'
import type { NavigationTab, PhotoItem } from '../../shared/validation/ipc-schemas'
import type { PhotoSimilarityTarget } from './types/photo-similarity'

export function App() {
  const [currentTab, setCurrentTab] = useState<NavigationTab>(() => resolveInitialNavigationTab())
  const [searchQuery, setSearchQuery] = useState('')
  const [duplicateReview, setDuplicateReview] = useState<{
    readonly tab: 'exact' | 'similar'
    readonly origin: 'all' | 'photos' | 'settings'
  } | null>(null)
  const [backupOrigin, setBackupOrigin] = useState<NavigationTab>('settings')
  const [backupInitialMode, setBackupInitialMode] = useState<'backup' | 'restore'>('backup')
  const [allFilesOrigin, setAllFilesOrigin] = useState<NavigationTab>('home')
  const [requestedIdentity, setRequestedIdentity] = useState<{
    readonly id: string
    readonly seq: number
    readonly origin: 'home' | 'search' | 'photos'
    readonly returnTab?: 'home' | 'all' | 'photos'
  } | null>(null)
  const [peopleDataVersion, setPeopleDataVersion] = useState(0)
  const [requestedPhotoIdentityFilter, setRequestedPhotoIdentityFilter] = useState<{
    identityId: string
    displayName: string
    kind: 'person' | 'pet'
    species: string
    seq: number
  } | null>(null)
  const [favoritesDataVersion, setFavoritesDataVersion] = useState(0)
  const [collectionsDataVersion, setCollectionsDataVersion] = useState(0)
  const [flagSyncToken, setFlagSyncToken] = useState(0)
  const [photoSimilarityTarget, setPhotoSimilarityTarget] = useState<PhotoSimilarityTarget | null>(
    null
  )
  const [isLibraryPhotoPickerOpen, setIsLibraryPhotoPickerOpen] = useState(false)
  const [photoSearchError, setPhotoSearchError] = useState<string | null>(null)
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false)
  const [onboardingSessionActive, setOnboardingSessionActive] = useState(false)
  const contentScrollRef = useRef<HTMLDivElement>(null)
  const scrollPositionsRef = useRef<Partial<Record<NavigationTab, number>>>({})
  const isMobileViewport = useMediaQuery('(max-width: 767px)')
  const mobileNavTriggerRef = useRef<HTMLButtonElement>(null)
  const appMenuBtnRef = useRef<HTMLButtonElement>(null)
  const headerSearchInputRef = useRef<HTMLInputElement>(null)
  const homeSearchInputRef = useRef<HTMLInputElement>(null)
  const restoreHomeSearchFocusRef = useRef(false)
  const { state, notifyTab, refreshStatus } = useVaultApi()
  const { theme, setTheme } = useTheme()
  const preferences = useAppPreferences()
  const updater = useAppUpdater()
  const scanJobs = useScanJobs()
  const completedScanJobId = scanJobs.job?.status === 'completed' ? scanJobs.job.jobId : null
  const featureReadiness = useFeatureReadiness({
    sourceCount: state.phase === 'ready' ? state.vaultStatus.sourceCount : 0,
    completedScanJobId
  })
  const searchPrep = useScanSearchPreparation(scanJobs.searchPreparation)
  const queuedSearchMessage =
    scanJobs.searchPreparation?.phase === 'waiting' ? searchPrep.summary.headline : null
  const isDuplicateReviewOpen = duplicateReview !== null
  const isUnifiedSurfaceActive =
    state.phase === 'ready' &&
    state.vaultStatus.sourceCount > 0 &&
    (currentTab === 'all' || currentTab === 'home') &&
    !isDuplicateReviewOpen
  const unifiedSearch = useUnifiedSearch({ isSurfaceActive: isUnifiedSurfaceActive })
  const activity = useUnifiedActivity(undefined, {
    externalScanJob: scanJobs.job,
    subscribeScanProgress: false
  })
  const isTestMode = state.phase === 'ready' && Boolean(state.appInfo.testMode?.enabled)

  useEffect(() => {
    document.title = isTestMode ? 'Personal Vault — TEST MODE' : 'Personal Vault'
  }, [isTestMode])

  const closeMobileNav = useCallback(() => {
    setIsMobileNavOpen(false)
  }, [])

  const restoreMenuFocusRef = useRef(false)

  const selectTab = useCallback(
    (tab: NavigationTab) => {
      if (contentScrollRef.current) {
        scrollPositionsRef.current[currentTab] = contentScrollRef.current.scrollTop
      }
      restoreMenuFocusRef.current = false
      setDuplicateReview(null)
      setCurrentTab(tab)
      setIsMobileNavOpen(false)
      preferences.recordVisitedTab(tab)
      void notifyTab(tab)
      requestAnimationFrame(() => {
        if (contentScrollRef.current) {
          contentScrollRef.current.scrollTop = scrollPositionsRef.current[tab] ?? 0
        }
      })
    },
    [currentTab, notifyTab, preferences]
  )

  const handleOpenBackupRestore = useCallback(
    (origin: NavigationTab, mode: 'backup' | 'restore' = 'backup') => {
      setBackupOrigin(origin)
      setBackupInitialMode(mode)
      selectTab('backup')
    },
    [selectTab]
  )

  const handleOpenAllFiles = useCallback(
    (origin: NavigationTab) => {
      setAllFilesOrigin(origin)
      if (unifiedSearch.hasActiveSearch || searchQuery.length > 0) {
        setSearchQuery('')
        unifiedSearch.clearSearch()
      }
      selectTab('all')
    },
    [searchQuery.length, selectTab, unifiedSearch]
  )

  const handleOpenIdentityGallery = useCallback(
    (
      identityId?: string,
      origin: 'home' | 'search' | 'photos' = 'home',
      returnTab?: 'home' | 'all' | 'photos'
    ) => {
      if (identityId) {
        setRequestedIdentity((prev) => ({
          id: identityId,
          seq: (prev?.seq ?? 0) + 1,
          origin,
          ...(returnTab ? { returnTab } : {})
        }))
      } else {
        setRequestedIdentity(null)
      }
      selectTab('people')
    },
    [selectTab]
  )

  const prevDuplicateOpenRef = useRef(isDuplicateReviewOpen)
  useEffect(() => {
    if (prevDuplicateOpenRef.current && !isDuplicateReviewOpen && restoreMenuFocusRef.current) {
      restoreMenuFocusRef.current = false
      appMenuBtnRef.current?.focus()
    }
    prevDuplicateOpenRef.current = isDuplicateReviewOpen
  }, [isDuplicateReviewOpen])

  const handleCloseDuplicateReview = useCallback(() => {
    restoreMenuFocusRef.current = true
    setDuplicateReview(null)
  }, [])

  const handleFindSimilarPhoto = useCallback(
    (photo: PhotoItem) => {
      restoreMenuFocusRef.current = false
      setDuplicateReview(null)
      setPhotoSearchError(null)
      setIsLibraryPhotoPickerOpen(false)
      setPhotoSimilarityTarget({ kind: 'library', photo })
      selectTab('photos')
    },
    [selectTab]
  )

  const handlePickPhotoFromComputer = useCallback(async () => {
    if (typeof window.api?.pickQueryPhoto !== 'function') return
    restoreMenuFocusRef.current = false
    setDuplicateReview(null)
    setPhotoSearchError(null)
    try {
      const picked = await window.api.pickQueryPhoto()
      if (picked.canceled || !picked.queryToken || !picked.fileName) {
        return
      }
      setPhotoSimilarityTarget({
        kind: 'external',
        queryToken: picked.queryToken,
        fileName: picked.fileName,
        previewDataUrl: picked.previewDataUrl
      })
      selectTab('photos')
    } catch (err) {
      setPhotoSearchError(
        err instanceof Error ? err.message : 'Could not open that photo for search.'
      )
    }
  }, [selectTab])

  // Close mobile drawer only when viewport transitions from mobile to desktop
  const prevMobileRef = useRef(isMobileViewport)
  useEffect(() => {
    if (prevMobileRef.current && !isMobileViewport && isMobileNavOpen) {
      setIsMobileNavOpen(false)
    }
    prevMobileRef.current = isMobileViewport
  }, [isMobileViewport, isMobileNavOpen])

  // When a scan completes, refresh vault status counts
  useEffect(() => {
    if (scanJobs.job?.status === 'completed') {
      void refreshStatus()
    }
  }, [scanJobs.job?.jobId, scanJobs.job?.status, scanJobs.job?.updatedAtMs, refreshStatus])

  // When Smart Photo Search finishes direct setup during an active unified search, refresh photos
  const prevPhotoReadyRef = useRef(searchPrep.photos.kind === 'ready')
  const {
    hasActiveSearch: unifiedHasActiveSearch,
    photos: { semanticPhase: unifiedPhotoSemanticPhase },
    retryPhotos: retryUnifiedPhotos
  } = unifiedSearch
  useEffect(() => {
    const isPhotoReady = searchPrep.photos.kind === 'ready'
    if (
      !prevPhotoReadyRef.current &&
      isPhotoReady &&
      unifiedHasActiveSearch &&
      unifiedPhotoSemanticPhase === 'unprovisioned'
    ) {
      retryUnifiedPhotos()
    }
    prevPhotoReadyRef.current = isPhotoReady
  }, [
    searchPrep.photos.kind,
    unifiedHasActiveSearch,
    unifiedPhotoSemanticPhase,
    retryUnifiedPhotos
  ])

  const scanPanelProps = {
    job: scanJobs.job,
    selectedRoots: scanJobs.selectedRoots,
    searchOptions: scanJobs.searchOptions,
    onSearchOptionsChange: scanJobs.setSearchOptions,
    actionError: scanJobs.actionError,
    onSelectRoots: scanJobs.selectRoots,
    onStartScan: scanJobs.startScan,
    onPauseScan: scanJobs.pauseScan,
    onResumeScan: scanJobs.resumeScan,
    onCancelScan: scanJobs.cancelScan,
    onDismissJob: scanJobs.dismissJob,
    onClearRoots: scanJobs.clearRoots,
    onClearJob: scanJobs.clearJob
  }

  const handlePeopleUpdated = useCallback(() => {
    setPeopleDataVersion((v) => v + 1)
  }, [])

  const handleFavoriteUpdated = useCallback(() => {
    setFavoritesDataVersion((v) => v + 1)
  }, [])

  const handleCollectionsUpdated = useCallback(() => {
    setCollectionsDataVersion((v) => v + 1)
  }, [])

  const showUnifiedSearchView =
    (currentTab === 'home' || currentTab === 'all') &&
    unifiedSearch.hasActiveSearch &&
    state.phase === 'ready' &&
    state.vaultStatus.sourceCount > 0

  useEffect(() => {
    if (!showUnifiedSearchView && restoreHomeSearchFocusRef.current) {
      restoreHomeSearchFocusRef.current = false
      homeSearchInputRef.current?.focus()
    }
  }, [showUnifiedSearchView])

  const hasRecoverablePendingOnboardingScan =
    state.phase === 'ready' &&
    featureReadiness.preferences.onboardingStatus === 'pending' &&
    state.vaultStatus.itemCount === 0 &&
    scanJobs.job !== null &&
    (scanJobs.job.status === 'cancelled' ||
      scanJobs.job.status === 'interrupted' ||
      scanJobs.job.status === 'failed' ||
      scanJobs.job.status === 'paused' ||
      scanJobs.job.status === 'running')

  const showGuidedOnboarding =
    state.phase === 'ready' &&
    currentTab !== 'backup' &&
    (onboardingSessionActive ||
      hasRecoverablePendingOnboardingScan ||
      (state.vaultStatus.sourceCount === 0 &&
        scanJobs.job === null &&
        featureReadiness.preferences.onboardingStatus === 'pending'))

  if (showGuidedOnboarding) {
    return (
      <div className="app-container app-container--onboarding">
        <main className="main-wrapper">
          <TestModeBanner testMode={state.appInfo.testMode} />
          <div className="content-area content-area--onboarding">
            <OnboardingFlow
              isTestMode={isTestMode}
              initialStep={hasRecoverablePendingOnboardingScan ? 'preparing' : 'welcome'}
              sampleFolderPath={state.appInfo.testMode?.sampleFolderPath ?? null}
              selectedRoots={scanJobs.selectedRoots}
              scanJob={scanJobs.job}
              scanActionError={scanJobs.actionError}
              featureReadiness={featureReadiness}
              onSelectRoots={scanJobs.selectRoots}
              onAddExplicitRoot={scanJobs.addExplicitRoot}
              onRemoveRoot={scanJobs.removeRoot}
              onStartScan={async (selection) => {
                setOnboardingSessionActive(true)
                const started = await scanJobs.startOnboardingScan()
                if (started) {
                  void featureReadiness.startAuthorizedFeatures(selection)
                }
                return started
              }}
              onPauseScan={() => void scanJobs.pauseScan()}
              onResumeScan={() => void scanJobs.resumeScan()}
              onCancelScan={() => void scanJobs.cancelScan()}
              onRetryScan={() => {
                setOnboardingSessionActive(true)
                void scanJobs.startOnboardingScan()
              }}
              onRestoreBackup={() => {
                setOnboardingSessionActive(false)
                handleOpenBackupRestore('home', 'restore')
              }}
              onExploreFirst={() => {
                setOnboardingSessionActive(false)
                featureReadiness.setOnboardingStatus('skipped')
              }}
              onCompleteOnboarding={() => {
                setOnboardingSessionActive(false)
                featureReadiness.setOnboardingStatus('completed')
                if (scanJobs.job?.status === 'completed') {
                  void scanJobs.dismissJob(scanJobs.job.jobId)
                }
                void refreshStatus()
                selectTab(resolveInitialNavigationTab())
              }}
            />
          </div>
        </main>
      </div>
    )
  }

  return (
    <div className="app-container">
      <Sidebar
        currentTab={currentTab}
        onSelectTab={(tab) => selectTab(tab)}
        appVersion={state.phase === 'ready' ? state.appInfo.version : undefined}
        isTestMode={isTestMode}
        updateState={updater.updateState}
        onCheckForUpdates={() => void updater.checkForUpdates()}
        isOpen={isMobileNavOpen}
        isMobileViewport={isMobileViewport}
        onClose={closeMobileNav}
        restoreFocusTo={() => mobileNavTriggerRef.current}
      />
      <main className="main-wrapper">
        <TestModeBanner testMode={state.phase === 'ready' ? state.appInfo.testMode : undefined} />
        <Header
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onSearchSubmit={(query) => {
            setDuplicateReview(null)
            if (currentTab !== 'home' && currentTab !== 'all') {
              selectTab('home')
            }
            unifiedSearch.submitSearch(query)
          }}
          onClearSearch={() => {
            if (currentTab === 'home') {
              restoreHomeSearchFocusRef.current = true
            }
            setSearchQuery('')
            unifiedSearch.clearSearch()
          }}
          hasActiveUnifiedSearch={unifiedSearch.hasActiveSearch}
          onPickPhotoFromComputer={() => void handlePickPhotoFromComputer()}
          onOpenLibraryPhotoPicker={() => {
            setPhotoSearchError(null)
            setIsLibraryPhotoPickerOpen(true)
          }}
          searchInputRef={headerSearchInputRef}
          state={state}
          currentTab={currentTab}
          isDuplicateReviewOpen={isDuplicateReviewOpen}
          onOpenReviewDuplicates={() => setDuplicateReview({ tab: 'exact', origin: 'all' })}
          onOpenReviewBursts={() => setDuplicateReview({ tab: 'similar', origin: 'photos' })}
          onBrowseAllFiles={() => handleOpenAllFiles(currentTab)}
          appMenuBtnRef={appMenuBtnRef}
          isNavOpen={isMobileNavOpen}
          onToggleNav={() => setIsMobileNavOpen((prev) => !prev)}
          navToggleRef={mobileNavTriggerRef}
          theme={theme}
          onSelectTheme={setTheme}
          onSelectIdentity={(id) => handleOpenIdentityGallery(id, 'home')}
          activity={activity}
          onOpenActivityDetails={(tab) => selectTab(tab)}
        />
        <UpdateBanner
          state={updater.updateState}
          onInstallNow={() => void updater.installUpdateNow()}
          onDefer={() => void updater.deferUpdate()}
          onCheckForUpdates={() => void updater.checkForUpdates()}
          onDismissError={() => void updater.dismissUpdateError()}
        />
        <div ref={contentScrollRef} className="content-area">
          {state.phase === 'loading' && (
            <div className="notice" role="status">
              Connecting to Personal Vault…
            </div>
          )}
          {state.phase === 'error' && (
            <div className="notice notice-error" role="alert">
              <strong>Something went wrong</strong>
              <p>{state.message}</p>
            </div>
          )}
          {state.phase === 'ready' && currentTab === 'backup' && (
            <BackupRestorePanel
              initialMode={backupInitialMode}
              onBack={() => selectTab(backupOrigin)}
              backLabel={backupOrigin === 'home' ? 'Back to Home' : 'Back to Settings'}
            />
          )}
          {state.phase === 'ready' && currentTab === 'settings' && !isDuplicateReviewOpen && (
            <SettingsPanel
              sourceCount={state.vaultStatus.sourceCount}
              isTestMode={isTestMode}
              preferences={preferences}
              featureReadiness={featureReadiness}
              theme={theme}
              onSelectTheme={setTheme}
              onOpenBackupRestore={() => handleOpenBackupRestore('settings')}
              onBrowseAllFiles={() => handleOpenAllFiles('settings')}
              onOpenReviewDuplicates={() =>
                setDuplicateReview({ tab: 'exact', origin: 'settings' })
              }
              onOpenReviewBursts={() => setDuplicateReview({ tab: 'similar', origin: 'settings' })}
              onAddFolder={() => void scanJobs.selectRoots()}
              onSourcesChanged={() => void refreshStatus()}
              onOpenPeoplePets={() => selectTab('people')}
              onRestoreHiddenMemories={
                typeof window.api?.homeRestoreMemories === 'function'
                  ? async () => {
                      await window.api.homeRestoreMemories()
                    }
                  : undefined
              }
            />
          )}
          {state.phase === 'ready' && currentTab === 'people' && (
            <PeoplePetsPanel
              sourceCount={state.vaultStatus.sourceCount}
              requestedIdentityId={requestedIdentity?.id ?? null}
              requestedIdentitySeq={requestedIdentity?.seq ?? 0}
              backToOriginLabel={
                requestedIdentity
                  ? requestedIdentity.origin === 'search'
                    ? 'Back to Search'
                    : requestedIdentity.origin === 'photos'
                      ? 'Back to Photos'
                      : 'Back to Home'
                  : null
              }
              onBackToOrigin={
                requestedIdentity
                  ? () => {
                      const backTab =
                        requestedIdentity.returnTab ??
                        (requestedIdentity.origin === 'photos'
                          ? 'photos'
                          : requestedIdentity.origin === 'search'
                            ? 'all'
                            : 'home')
                      setRequestedIdentity(null)
                      selectTab(backTab)
                    }
                  : undefined
              }
              onDataChanged={handlePeopleUpdated}
              onFavoriteUpdated={handleFavoriteUpdated}
              onSearchInPhotos={(identity) => {
                setRequestedPhotoIdentityFilter((prev) => ({
                  ...identity,
                  seq: (prev?.seq ?? 0) + 1
                }))
                selectTab('photos')
              }}
              onSelectFolders={() => {
                void scanJobs.selectRoots()
              }}
            />
          )}
          {state.phase === 'ready' &&
            currentTab !== 'backup' &&
            currentTab !== 'settings' &&
            currentTab !== 'people' &&
            state.vaultStatus.sourceCount === 0 &&
            !(
              (currentTab === 'home' || currentTab === 'all') &&
              !isDuplicateReviewOpen &&
              scanJobs.job?.status === 'completed'
            ) && (
              <EmptyState
                currentTab={currentTab}
                scanJobsProps={scanPanelProps}
                queuedSearchMessage={queuedSearchMessage}
                onOpenRestoreBackup={() => handleOpenBackupRestore('home', 'restore')}
              />
            )}
          {photoSearchError && !isDuplicateReviewOpen && (
            <div className="notice notice-error" role="alert">
              <span>{photoSearchError}</span>
            </div>
          )}
          {state.phase === 'ready' &&
            state.vaultStatus.sourceCount > 0 &&
            isDuplicateReviewOpen && (
              <DuplicateReviewPanel
                initialTab={duplicateReview.tab}
                origin={duplicateReview.origin}
                onBack={handleCloseDuplicateReview}
                scanJob={scanJobs.job}
                onScanForDuplicates={(roots) => void scanJobs.startScanForRoots(roots)}
                onResumeScan={() => void scanJobs.resumeScan()}
                onBurstFlagsUpdated={() => setFlagSyncToken((n) => n + 1)}
              />
            )}
          {state.phase === 'ready' &&
            state.vaultStatus.sourceCount > 0 &&
            (currentTab === 'photos' ||
              (currentTab === 'people' && requestedIdentity?.origin === 'photos')) && (
              <div
                className="origin-view-preserve origin-view-preserve--fill"
                hidden={isDuplicateReviewOpen || currentTab !== 'photos'}
              >
                <PhotosPanel
                  scanJobs={scanPanelProps}
                  similarityTarget={photoSimilarityTarget}
                  isBackgroundHidden={isDuplicateReviewOpen || currentTab !== 'photos'}
                  externalFlagSyncToken={flagSyncToken}
                  requestedIdentityFilter={requestedPhotoIdentityFilter}
                  peopleDataVersion={peopleDataVersion}
                  onFindSimilarPhoto={handleFindSimilarPhoto}
                  onClearSimilarityTarget={() => setPhotoSimilarityTarget(null)}
                  onPickPhotoFromComputer={() => void handlePickPhotoFromComputer()}
                  onOpenLibraryPhotoPicker={() => {
                    setPhotoSearchError(null)
                    setIsLibraryPhotoPickerOpen(true)
                  }}
                  onPeopleUpdated={handlePeopleUpdated}
                  onFavoriteUpdated={handleFavoriteUpdated}
                  onOpenSettings={() => selectTab('settings')}
                  onSelectIdentity={(id) => handleOpenIdentityGallery(id, 'photos')}
                />
              </div>
            )}
          {state.phase === 'ready' &&
            state.vaultStatus.sourceCount > 0 &&
            currentTab === 'documents' && <DocumentsPanel scanJobs={scanPanelProps} />}
          {state.phase === 'ready' &&
            state.vaultStatus.sourceCount > 0 &&
            currentTab === 'favorites' && (
              <FavoritesPanel
                favoritesDataVersion={favoritesDataVersion}
                onNavigatePhotos={() => selectTab('photos')}
                onFindSimilarPhoto={handleFindSimilarPhoto}
                onPeopleUpdated={handlePeopleUpdated}
                onFavoriteUpdated={handleFavoriteUpdated}
              />
            )}
          {state.phase === 'ready' &&
            state.vaultStatus.sourceCount > 0 &&
            currentTab === 'collections' && (
              <CollectionsPanel
                collectionsDataVersion={collectionsDataVersion}
                onCollectionsUpdated={handleCollectionsUpdated}
                onPeopleUpdated={handlePeopleUpdated}
                onFavoriteUpdated={handleFavoriteUpdated}
                onFindSimilarPhoto={handleFindSimilarPhoto}
              />
            )}
          {state.phase === 'ready' &&
            (currentTab === 'home' || currentTab === 'all') &&
            (state.vaultStatus.sourceCount > 0 || scanJobs.job?.status === 'completed') && (
              <div className="origin-view-preserve" hidden={isDuplicateReviewOpen}>
                {showUnifiedSearchView ? (
                  <>
                    <CompactSearchPrepBanner
                      searchPrep={searchPrep}
                      onDismiss={scanJobs.dismissSearchPreparation}
                    />
                    <UnifiedSearchPanel
                      search={unifiedSearch}
                      isMobileViewport={isMobileViewport}
                      isBackgroundHidden={isDuplicateReviewOpen}
                      onNavigateTab={(tab) => selectTab(tab)}
                      onSelectIdentity={(id) =>
                        handleOpenIdentityGallery(
                          id,
                          'search',
                          currentTab === 'home' ? 'home' : 'all'
                        )
                      }
                      onFindSimilarPhoto={handleFindSimilarPhoto}
                      onEnablePhotoSearch={() => scanJobs.enableSearchPreparation({ photos: true })}
                      onEnableDocumentSearch={() =>
                        scanJobs.enableSearchPreparation({ documents: true })
                      }
                      onPeopleUpdated={handlePeopleUpdated}
                      onFavoriteUpdated={handleFavoriteUpdated}
                    />
                  </>
                ) : scanJobs.job?.status === 'completed' &&
                  !(
                    currentTab === 'home' &&
                    state.vaultStatus.itemCount > 0 &&
                    featureReadiness.preferences.onboardingStatus === 'completed'
                  ) ? (
                  <div className="scan-handoff-stage">
                    <ScanCompletionCard
                      job={scanJobs.job}
                      vaultStatus={state.vaultStatus}
                      searchPrep={searchPrep}
                      onContinueToLibrary={() => {
                        if (scanJobs.job) {
                          void scanJobs.dismissJob(scanJobs.job.jobId)
                        }
                      }}
                      onDismiss={() => {
                        if (scanJobs.job) {
                          void scanJobs.dismissJob(scanJobs.job.jobId)
                        }
                      }}
                      onAddFolders={() => {
                        const jobId = scanJobs.job?.jobId
                        void scanJobs.selectRoots().then((added) => {
                          if (added && jobId !== undefined) {
                            void scanJobs.dismissJob(jobId)
                          }
                        })
                      }}
                    />
                  </div>
                ) : currentTab === 'all' ? (
                  <AllItemsLibraryPanel
                    vaultStatus={state.vaultStatus}
                    scanJobs={scanPanelProps}
                    queuedSearchMessage={queuedSearchMessage}
                    searchPrep={searchPrep}
                    viewMode={unifiedSearch.viewMode}
                    onSetViewMode={unifiedSearch.setViewMode}
                    isBackgroundHidden={isDuplicateReviewOpen}
                    onFindSimilarPhoto={handleFindSimilarPhoto}
                    onDismissPrepBanner={scanJobs.dismissSearchPreparation}
                    onPeopleUpdated={handlePeopleUpdated}
                    onFavoriteUpdated={handleFavoriteUpdated}
                    onBack={() => selectTab(allFilesOrigin)}
                    backLabel={allFilesOrigin === 'settings' ? 'Back to Settings' : 'Back to Home'}
                  />
                ) : (
                  <HomePanel
                    vaultStatus={state.vaultStatus}
                    scanJobs={scanPanelProps}
                    queuedSearchMessage={queuedSearchMessage}
                    featureReadiness={featureReadiness}
                    preferences={preferences}
                    searchQuery={searchQuery}
                    searchInputRef={homeSearchInputRef}
                    onSearchChange={setSearchQuery}
                    onSearchSubmit={(query) => {
                      setDuplicateReview(null)
                      unifiedSearch.submitSearch(query)
                    }}
                    onPickPhotoFromComputer={() => void handlePickPhotoFromComputer()}
                    onOpenLibraryPhotoPicker={() => {
                      setPhotoSearchError(null)
                      setIsLibraryPhotoPickerOpen(true)
                    }}
                    onNavigateTab={(tab) => selectTab(tab)}
                    onOpenIdentityGallery={(id) => handleOpenIdentityGallery(id, 'home')}
                    onOpenBackupRestore={() => handleOpenBackupRestore('home')}
                    onBrowseAllFiles={() => handleOpenAllFiles('home')}
                    onFindSimilarPhoto={handleFindSimilarPhoto}
                    viewMode={unifiedSearch.viewMode}
                    onSetViewMode={unifiedSearch.setViewMode}
                    isBackgroundHidden={isDuplicateReviewOpen}
                    peopleDataVersion={peopleDataVersion}
                    favoritesDataVersion={favoritesDataVersion}
                    collectionsDataVersion={collectionsDataVersion}
                    onPeopleUpdated={handlePeopleUpdated}
                    onFavoriteUpdated={handleFavoriteUpdated}
                  />
                )}
              </div>
            )}
        </div>
      </main>
      <LibraryPhotoPickerModal
        open={isLibraryPhotoPickerOpen}
        onClose={() => setIsLibraryPhotoPickerOpen(false)}
        onSelectPhoto={handleFindSimilarPhoto}
      />
    </div>
  )
}
