import { useCallback, useEffect, useRef, useState } from 'react'
import { DuplicateReviewPanel } from './components/DuplicateReviewPanel'
import { DocumentsPanel } from './components/DocumentsPanel'
import { EmptyState } from './components/EmptyState'
import { Header } from './components/Header'
import { LibraryPhotoPickerModal } from './components/LibraryPhotoPickerModal'
import { PhotosPanel } from './components/PhotosPanel'
import { ScanJobsPanel } from './components/ScanJobsPanel'
import { ScanSearchPreparation } from './components/ScanSearchPreparation'
import { Sidebar } from './components/Sidebar'
import { UnifiedSearchPanel } from './components/UnifiedSearchPanel'
import { UpdateBanner } from './components/UpdateBanner'
import { BackupRestorePanel } from './components/BackupRestorePanel'
import { useAppUpdater } from './hooks/useAppUpdater'
import { useScanJobs } from './hooks/useScanJobs'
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
  const isDuplicateReviewOpen = duplicateReview !== null
  const isAllSurfaceActive =
    state.phase === 'ready' &&
    state.vaultStatus.sourceCount > 0 &&
    currentTab === 'all' &&
    !isDuplicateReviewOpen
  const unifiedSearch = useUnifiedSearch({ isSurfaceActive: isAllSurfaceActive })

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
  }, [scanJobs.job?.status, refreshStatus])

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
        updateState={updater.updateState}
        onCheckForUpdates={() => void updater.checkForUpdates()}
        isOpen={isMobileNavOpen}
        isMobileViewport={isMobileViewport}
        onClose={closeMobileNav}
        restoreFocusTo={() => mobileNavTriggerRef.current}
      />
      <main className="main-wrapper">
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
          {scanJobs.searchPreparation &&
            !isDuplicateReviewOpen &&
            (currentTab === 'all' || currentTab === 'photos' || currentTab === 'documents') && (
              <ScanSearchPreparation
                key={scanJobs.searchPreparation.jobId}
                options={scanJobs.searchPreparation.options}
                phase={scanJobs.searchPreparation.phase}
                onNavigate={selectTab}
                onDismiss={scanJobs.dismissSearchPreparation}
              />
            )}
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
          {state.phase === 'ready' &&
            currentTab !== 'backup' &&
            state.vaultStatus.sourceCount === 0 && (
              <EmptyState currentTab={currentTab} scanJobsProps={scanPanelProps} />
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
              <div className="origin-view-preserve" hidden={isDuplicateReviewOpen}>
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
          {state.phase === 'ready' && state.vaultStatus.sourceCount > 0 && currentTab === 'all' && (
            <div className="origin-view-preserve" hidden={isDuplicateReviewOpen}>
              {unifiedSearch.hasActiveSearch ? (
                <UnifiedSearchPanel
                  search={unifiedSearch}
                  isMobileViewport={isMobileViewport}
                  isBackgroundHidden={isDuplicateReviewOpen}
                  onNavigateTab={selectTab}
                  onFindSimilarPhoto={handleFindSimilarPhoto}
                />
              ) : (
                <div className="catalog-populated-view">
                  <ScanJobsPanel {...scanPanelProps} />
                  <div className="populated-summary-card">
                    <h2>Catalog Inventory</h2>
                    <p>
                      Connected Sources: <strong>{state.vaultStatus.sourceCount}</strong>
                    </p>
                    <p>
                      Cataloged Files: <strong>{state.vaultStatus.itemCount}</strong>
                    </p>
                  </div>
                </div>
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
