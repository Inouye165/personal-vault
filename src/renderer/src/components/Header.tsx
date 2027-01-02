import {
  Check,
  Copy,
  FolderOpen,
  Images,
  Menu,
  Moon,
  MoreHorizontal,
  Search,
  Sun,
  X
} from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject
} from 'react'
import type { BridgeState } from '../hooks/useVaultApi'
import type { ThemeMode } from '../hooks/useTheme'
import type { NavigationTab } from '../../../shared/validation/ipc-schemas'
import type { UnifiedActivityState } from '../hooks/useUnifiedActivity'
import { ActivityIndicator } from './ActivityIndicator'
import { ActivityPanel } from './ActivityPanel'
import { SearchByPhotoButton } from './SearchByPhotoButton'
import { PeopleNameLookupDropdown } from './home/PeopleNameLookupDropdown'

interface HeaderProps {
  searchQuery: string
  onSearchChange: (query: string) => void
  onSearchSubmit?: (query: string) => void
  onClearSearch?: () => void
  hasActiveUnifiedSearch?: boolean
  onPickPhotoFromComputer?: () => void
  onOpenLibraryPhotoPicker?: () => void
  searchInputRef?: RefObject<HTMLInputElement | null>
  state: BridgeState
  currentTab?: NavigationTab
  isDuplicateReviewOpen?: boolean
  onOpenReviewDuplicates?: () => void
  onOpenReviewBursts?: () => void
  onBrowseAllFiles?: () => void
  appMenuBtnRef?: RefObject<HTMLButtonElement | null>
  isNavOpen?: boolean
  onToggleNav?: () => void
  navToggleRef?: RefObject<HTMLButtonElement | null>
  theme?: ThemeMode
  onSelectTheme?: (theme: ThemeMode) => void
  onSelectIdentity?: (identityId: string) => void
  activity?: UnifiedActivityState
  onOpenActivityDetails?: (tab: NavigationTab, taskId: string) => void
}

function statusLabel(state: BridgeState): string {
  switch (state.phase) {
    case 'loading':
      return 'Connecting…'
    case 'error':
      return 'Unavailable'
    case 'ready':
      return state.vaultStatus.sourceCount === 0
        ? 'No sources connected'
        : `${state.vaultStatus.itemCount} items in library`
  }
}

export function Header({
  searchQuery,
  onSearchChange,
  onSearchSubmit,
  onClearSearch,
  hasActiveUnifiedSearch = false,
  onPickPhotoFromComputer,
  onOpenLibraryPhotoPicker,
  searchInputRef,
  state,
  currentTab,
  isDuplicateReviewOpen = false,
  onOpenReviewDuplicates,
  onOpenReviewBursts,
  onBrowseAllFiles,
  appMenuBtnRef: externalAppMenuBtnRef,
  isNavOpen = false,
  onToggleNav,
  navToggleRef,
  theme = 'light',
  onSelectTheme,
  onSelectIdentity,
  activity,
  onOpenActivityDetails
}: HeaderProps) {
  const internalInputRef = useRef<HTMLInputElement | null>(null)
  const resolvedInputRef = searchInputRef ?? internalInputRef
  const [isAppMenuOpen, setIsAppMenuOpen] = useState(false)
  const [isSearchFocused, setIsSearchFocused] = useState(false)
  const searchFormRef = useRef<HTMLFormElement>(null)
  const activityBtnRef = useRef<HTMLButtonElement>(null)
  const appMenuWrapperRef = useRef<HTMLDivElement>(null)
  const internalAppMenuBtnRef = useRef<HTMLButtonElement>(null)
  const resolvedAppMenuBtnRef = externalAppMenuBtnRef ?? internalAppMenuBtnRef
  const hideGlobalSearch =
    currentTab === 'photos' ||
    currentTab === 'documents' ||
    currentTab === 'backup' ||
    currentTab === 'settings' ||
    isDuplicateReviewOpen ||
    (state.phase === 'ready' && state.vaultStatus.sourceCount === 0) ||
    (currentTab === 'home' &&
      state.phase === 'ready' &&
      state.vaultStatus.sourceCount > 0 &&
      !hasActiveUnifiedSearch)
  const searchAvailable =
    state.phase === 'ready' && state.vaultStatus.sourceCount > 0 && !hideGlobalSearch
  const showReviewDuplicatesAction =
    state.phase === 'ready' &&
    state.vaultStatus.sourceCount > 0 &&
    !isDuplicateReviewOpen &&
    (currentTab === 'all' || currentTab === 'home' || currentTab === 'people') &&
    Boolean(onOpenReviewDuplicates)
  const showReviewBurstsAction =
    state.phase === 'ready' &&
    state.vaultStatus.sourceCount > 0 &&
    !isDuplicateReviewOpen &&
    currentTab === 'photos' &&
    Boolean(onOpenReviewBursts)

  useEffect(() => {
    if (!isAppMenuOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      if (appMenuWrapperRef.current && !appMenuWrapperRef.current.contains(event.target as Node)) {
        setIsAppMenuOpen(false)
      }
    }
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setIsAppMenuOpen(false)
        resolvedAppMenuBtnRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleDocumentKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleDocumentKeyDown)
    }
  }, [isAppMenuOpen, resolvedAppMenuBtnRef])

  useEffect(() => {
    if (!isAppMenuOpen) return
    const firstItem = appMenuWrapperRef.current?.querySelector<HTMLButtonElement>(
      '#app-appearance-menu [role="menuitem"], #app-appearance-menu [role="menuitemradio"]'
    )
    firstItem?.focus()
  }, [isAppMenuOpen])

  const handleMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const menuItems = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"], [role="menuitemradio"]'
      )
    )
    if (menuItems.length === 0) return
    const idx = menuItems.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      menuItems[(idx + 1) % menuItems.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      menuItems[(idx - 1 + menuItems.length) % menuItems.length]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      menuItems[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      menuItems[menuItems.length - 1]?.focus()
    }
  }

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (searchFormRef.current && !searchFormRef.current.contains(event.target as Node)) {
        setIsSearchFocused(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [])

  const triggerSubmit = () => {
    if (!searchAvailable) return
    setIsSearchFocused(false)
    const trimmed = searchQuery.trim()
    if (trimmed) {
      onSearchSubmit?.(trimmed)
    }
  }

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    triggerSubmit()
  }

  const handleClear = () => {
    onSearchChange('')
    onClearSearch?.()
    resolvedInputRef.current?.focus()
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      triggerSubmit()
    } else if (e.key === 'Escape' && (searchQuery.length > 0 || hasActiveUnifiedSearch)) {
      e.preventDefault()
      handleClear()
    }
  }

  return (
    <header className="top-bar">
      <button
        ref={navToggleRef}
        type="button"
        className="mobile-nav-toggle-btn"
        onClick={onToggleNav}
        aria-label="Open navigation menu"
        aria-expanded={isNavOpen}
        aria-controls="main-sidebar"
      >
        <Menu size={20} aria-hidden="true" />
      </button>

      {!hideGlobalSearch && (
        <form
          ref={searchFormRef}
          className="header-search-form"
          role="search"
          onSubmit={handleSubmit}
          style={{ position: 'relative' }}
        >
          <div className="search-box">
            <Search size={16} className="header-search-icon" aria-hidden="true" />
            <input
              ref={resolvedInputRef}
              type="search"
              className="search-input"
              placeholder="Search photos, people, pets and documents"
              value={searchQuery}
              maxLength={500}
              onFocus={() => setIsSearchFocused(true)}
              onChange={(event) => {
                onSearchChange(event.target.value)
                setIsSearchFocused(true)
              }}
              onKeyDown={handleKeyDown}
              aria-label="Search photos, people, pets and documents"
              aria-describedby="search-help"
              disabled={!searchAvailable}
            />
            {searchAvailable && (searchQuery.length > 0 || hasActiveUnifiedSearch) && (
              <button
                type="button"
                className="header-search-clear-btn"
                data-testid="unified-search-clear-btn"
                aria-label="Clear search"
                onClick={handleClear}
              >
                <X size={15} aria-hidden="true" />
              </button>
            )}
            {onPickPhotoFromComputer && onOpenLibraryPhotoPicker && (
              <SearchByPhotoButton
                disabled={!searchAvailable}
                onPickFromComputer={onPickPhotoFromComputer}
                onPickFromLibrary={onOpenLibraryPhotoPicker}
                testId="search-with-photo-btn"
              />
            )}
            <span id="search-help" className="visually-hidden">
              {searchAvailable
                ? 'Press Enter to search across photos and documents.'
                : state.phase === 'loading'
                  ? 'Loading your library…'
                  : state.phase === 'error'
                    ? 'Search is temporarily unavailable.'
                    : 'Search is unavailable until a source folder has been connected.'}
            </span>
          </div>
          {onSelectIdentity && (
            <PeopleNameLookupDropdown
              query={searchQuery}
              isOpen={searchAvailable && isSearchFocused}
              onSelectIdentity={(id) => {
                setIsSearchFocused(false)
                onSelectIdentity(id)
              }}
              onClose={() => setIsSearchFocused(false)}
              testId="header-people-lookup-dropdown"
            />
          )}
        </form>
      )}

      <div className="top-status">
        {activity && (
          <div className="activity-wrapper">
            <ActivityIndicator activity={activity} buttonRef={activityBtnRef} />
            <ActivityPanel
              activity={activity}
              triggerRef={activityBtnRef}
              onOpenDetails={onOpenActivityDetails}
            />
          </div>
        )}

        <span className="status-badge">
          {state.phase !== 'ready' && (
            <span className={`status-dot ${state.phase}`} aria-hidden="true" />
          )}
          <span>{statusLabel(state)}</span>
        </span>

        <div ref={appMenuWrapperRef} className="app-menu-wrapper">
          <button
            ref={resolvedAppMenuBtnRef}
            type="button"
            className="app-menu-trigger-btn"
            data-testid="app-menu-btn"
            aria-label="App menu"
            aria-haspopup="menu"
            aria-expanded={isAppMenuOpen}
            aria-controls="app-appearance-menu"
            onClick={() => setIsAppMenuOpen((prev) => !prev)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setIsAppMenuOpen(true)
              }
            }}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>

          {isAppMenuOpen && (
            <div
              id="app-appearance-menu"
              className="app-menu-popover"
              data-testid="app-menu"
              role="menu"
              aria-label="App menu"
              onKeyDown={handleMenuKeyDown}
            >
              {showReviewDuplicatesAction && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="menu-review-duplicates"
                    className="app-menu-item"
                    onClick={() => {
                      setIsAppMenuOpen(false)
                      onOpenReviewDuplicates?.()
                    }}
                  >
                    <span className="app-menu-item-label">
                      <Copy size={15} aria-hidden="true" />
                      <span>Review duplicates</span>
                    </span>
                  </button>
                  <div className="app-menu-divider" role="separator" />
                </>
              )}
              {showReviewBurstsAction && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="menu-review-bursts"
                    className="app-menu-item"
                    onClick={() => {
                      setIsAppMenuOpen(false)
                      onOpenReviewBursts?.()
                    }}
                  >
                    <span className="app-menu-item-label">
                      <Images size={15} aria-hidden="true" />
                      <span>Review bursts and similar photos</span>
                    </span>
                  </button>
                  <div className="app-menu-divider" role="separator" />
                </>
              )}
              {state.phase === 'ready' && state.vaultStatus.sourceCount > 0 && onBrowseAllFiles && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="menu-browse-all-files"
                    className="app-menu-item"
                    onClick={() => {
                      setIsAppMenuOpen(false)
                      onBrowseAllFiles()
                    }}
                  >
                    <span className="app-menu-item-label">
                      <FolderOpen size={15} aria-hidden="true" />
                      <span>Browse all files</span>
                    </span>
                  </button>
                  <div className="app-menu-divider" role="separator" />
                </>
              )}
              <div className="app-menu-section-title" role="presentation">
                Appearance
              </div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={theme === 'light'}
                data-testid="theme-option-light"
                className={`app-menu-item ${theme === 'light' ? 'selected' : ''}`}
                onClick={() => {
                  onSelectTheme?.('light')
                  setIsAppMenuOpen(false)
                }}
              >
                <span className="app-menu-item-label">
                  <Sun size={15} aria-hidden="true" />
                  <span>Light</span>
                </span>
                {theme === 'light' && <Check size={14} aria-hidden="true" />}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={theme === 'dark'}
                data-testid="theme-option-dark"
                className={`app-menu-item ${theme === 'dark' ? 'selected' : ''}`}
                onClick={() => {
                  onSelectTheme?.('dark')
                  setIsAppMenuOpen(false)
                }}
              >
                <span className="app-menu-item-label">
                  <Moon size={15} aria-hidden="true" />
                  <span>Dark</span>
                </span>
                {theme === 'dark' && <Check size={14} aria-hidden="true" />}
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}
