import { useCallback, useEffect, useRef, useState } from 'react'
import { AllItemsLibraryPanel } from './components/AllItemsLibraryPanel'
import { DuplicateReviewPanel } from './components/DuplicateReviewPanel'
import { DocumentsPanel } from './components/DocumentsPanel'
import { EmptyState } from './components/EmptyState'
import { Header } from './components/Header'
import { LibraryPhotoPickerModal } from './components/LibraryPhotoPickerModal'
import { PeoplePetsPanel } from './components/PeoplePetsPanel'
import { PhotosPanel } from './components/PhotosPanel'
import { ScanCompletionCard } from './components/ScanCompletionCard'
import { CompactSearchPrepBanner } from './components/ScanSearchPreparation'
import { Sidebar } from './components/Sidebar'
import { TestModeBanner } from './components/TestModeBanner'
import { UnifiedSearchPanel } from './components/UnifiedSearchPanel'
import { UpdateBanner } from './components/UpdateBanner'
import { BackupRestorePanel } from './components/BackupRestorePanel'
import { useAppUpdater } from './hooks/useAppUpdater'
import { useScanJobs } from './hooks/useScanJobs'
import { useScanSearchPreparation } from './hooks/useScanSearchPreparation'
import { useMediaQuery } from './hooks/useMediaQuery'
import { useTheme } from './hooks/useTheme'
import { useUnifiedSearch } from './hooks/useUnifiedSearch'
import { useVaultApi } from './hooks/useVaultApi'
import type { NavigationTab, PhotoItem } from '../../shared/validation/ipc-schemas'
import type { PhotoSimilarityTarget } from './types/photo-similarity'

export function App() {
  const [currentTab, setCurrentTab] = useState<NavigationTab>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [duplicateReview, setDuplicateReview] = useState<{
    readonly tab: 'exact' | 'similar'
    readonly origin: 'all' | 'photos'
  } | null>(null)
  const [flagSyncToken, setFlagSyncToken] = useState(0)
  const [photoSimilarityTarget, setPhotoSimilarityTarget] = useState<PhotoSimilarityTarget | null>(
    null
  )
  const [isLibraryPhotoPickerOpen, setIsLibraryPhotoPickerOpen] = useState(false)
  const [photoSearchError, setPhotoSearchError] = useState<string | null>(null)
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false)
  const isMobileViewport = useMediaQuery('(max-width: 767px)')
  const mobileNavTriggerRef = useRef<HTMLButtonElement>(null)
  const appMenuBtnRef = useRef<HTMLButtonElement>(null)
  const headerSearchInputRef = useRef<HTMLInputElement>(null)
  const { state, notifyTab, refreshStatus } = useVaultApi()
  const { theme, setTheme } = useTheme()
  const updater = useAppUpdater()
  const scanJobs = useScanJobs()
  const searchPrep = useScanSearchPreparation(scanJobs.searchPreparation)
  const queuedSearchMessage =
    scanJobs.searchPreparation?.phase === 'waiting' ? searchPrep.summary.headline : null
  const isDuplicateReviewOpen = duplicateReview !== null
  const isAllSurfaceActive =
    state.phase === 'ready' &&
    state.vaultStatus.sourceCount > 0 &&
    currentTab === 'all' &&
    !isDuplicateReviewOpen
  const unifiedSearch = useUnifiedSearch({ isSurfaceActive: isAllSurfaceActive })
  const isTestMode = state.phase === 'ready' && Boolean(state.appInfo.testMode?.enabled)

  useEffect(() => {
    document.title = isTestMode ? 'Personal Vault — TEST MODE' : 'Personal Vault'
  }, [isTestMode])

  const closeMobileNav = useCallback(() => {
    setIsMobileNavOpen(false)
  }, [])

  const restoreMenuFocusRef = useRef(false)

  const selectTab = (tab: NavigationTab) => {
    restoreMenuFocusRef.current = false
    setDuplicateReview(null)
    setCurrentTab(tab)
    setIsMobileNavOpen(false)
    void notifyTab(tab)
  }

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
      setCurrentTab('photos')
      setIsMobileNavOpen(false)
      void notifyTab('photos')
    },
    [notifyTab]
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
      setCurrentTab('photos')
      setIsMobileNavOpen(false)
      void notifyTab('photos')
    } catch (err) {
      setPhotoSearchError(
        err instanceof Error ? err.message : 'Could not open that photo for search.'
      )
    }
  }, [notifyTab])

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

  return (
    <div className="app-container">
      <Sidebar
        currentTab={currentTab}
        onSelectTab={selectTab}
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
            if (currentTab !== 'all') {
              selectTab('all')
            }
            unifiedSearch.submitSearch(query)
          }}
          onClearSearch={() => {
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
          appMenuBtnRef={appMenuBtnRef}
          isNavOpen={isMobileNavOpen}
          onToggleNav={() => setIsMobileNavOpen((prev) => !prev)}
          navToggleRef={mobileNavTriggerRef}
          theme={theme}
          onSelectTheme={setTheme}
        />
        <UpdateBanner
          state={updater.updateState}
          onInstallNow={() => void updater.installUpdateNow()}
          onDefer={() => void updater.deferUpdate()}
          onCheckForUpdates={() => void updater.checkForUpdates()}
          onDismissError={() => void updater.dismissUpdateError()}
        />
        <div className="content-area">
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
          {state.phase === 'ready' && currentTab === 'backup' && <BackupRestorePanel />}
          {state.phase === 'ready' && currentTab === 'people' && (
            <PeoplePetsPanel
              sourceCount={state.vaultStatus.sourceCount}
              onSelectFolders={() => {
                void scanJobs.selectRoots()
              }}
            />
          )}
          {state.phase === 'ready' &&
            currentTab !== 'backup' &&
            currentTab !== 'people' &&
            state.vaultStatus.sourceCount === 0 &&
            !(
              currentTab === 'all' &&
              !isDuplicateReviewOpen &&
              scanJobs.job?.status === 'completed'
            ) && (
              <EmptyState
                currentTab={currentTab}
                scanJobsProps={scanPanelProps}
                queuedSearchMessage={queuedSearchMessage}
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
            currentTab === 'photos' && (
              <div
                className="origin-view-preserve origin-view-preserve--fill"
                hidden={isDuplicateReviewOpen}
              >
                <PhotosPanel
                  scanJobs={scanPanelProps}
                  similarityTarget={photoSimilarityTarget}
                  isBackgroundHidden={isDuplicateReviewOpen}
                  externalFlagSyncToken={flagSyncToken}
                  onFindSimilarPhoto={handleFindSimilarPhoto}
                  onClearSimilarityTarget={() => setPhotoSimilarityTarget(null)}
                  onPickPhotoFromComputer={() => void handlePickPhotoFromComputer()}
                  onOpenLibraryPhotoPicker={() => {
                    setPhotoSearchError(null)
                    setIsLibraryPhotoPickerOpen(true)
                  }}
                />
              </div>
            )}
          {state.phase === 'ready' &&
            state.vaultStatus.sourceCount > 0 &&
            currentTab === 'documents' && <DocumentsPanel scanJobs={scanPanelProps} />}
          {state.phase === 'ready' &&
            currentTab === 'all' &&
            (state.vaultStatus.sourceCount > 0 || scanJobs.job?.status === 'completed') && (
              <div className="origin-view-preserve" hidden={isDuplicateReviewOpen}>
                {unifiedSearch.hasActiveSearch && state.vaultStatus.sourceCount > 0 ? (
                  <>
                    <CompactSearchPrepBanner
                      searchPrep={searchPrep}
                      onDismiss={scanJobs.dismissSearchPreparation}
                    />
                    <UnifiedSearchPanel
                      search={unifiedSearch}
                      isMobileViewport={isMobileViewport}
                      isBackgroundHidden={isDuplicateReviewOpen}
                      onNavigateTab={selectTab}
                      onFindSimilarPhoto={handleFindSimilarPhoto}
                      onEnablePhotoSearch={() => scanJobs.enableSearchPreparation({ photos: true })}
                      onEnableDocumentSearch={() =>
                        scanJobs.enableSearchPreparation({ documents: true })
                      }
                    />
                  </>
                ) : scanJobs.job?.status === 'completed' ? (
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
                ) : (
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
