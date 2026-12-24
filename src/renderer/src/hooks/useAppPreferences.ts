import { useCallback, useState } from 'react'
import type { NavigationTab } from '../../../shared/validation/ipc-schemas'

export type UserPrimaryTab =
  'home' | 'photos' | 'people' | 'documents' | 'favorites' | 'collections'

export type StartupPagePreference = UserPrimaryTab | 'last_visited'

export const STARTUP_PAGE_STORAGE_KEY = 'pv.preferences.startupPage'
export const STARTUP_PAGE_EXPLICIT_KEY = 'pv.preferences.startupPageExplicit'
export const LAST_VISITED_TAB_STORAGE_KEY = 'pv.preferences.lastVisitedTab'
export const HOME_SHOW_MEMORIES_KEY = 'pv.preferences.home.showMemories'
export const HOME_SHOW_RECENT_DOCS_KEY = 'pv.preferences.home.showRecentDocuments'
export const HOME_SHOW_DOC_PREVIEWS_KEY = 'pv.preferences.home.showDocumentPreviews'
export const HOME_DISMISSED_SUGGESTIONS_KEY = 'pv.preferences.home.dismissedSuggestions'

const VALID_PRIMARY_TABS: ReadonlySet<string> = new Set<UserPrimaryTab>([
  'home',
  'photos',
  'people',
  'documents',
  'favorites',
  'collections'
])

export const STARTUP_PAGE_OPTIONS: readonly {
  readonly value: StartupPagePreference
  readonly label: string
}[] = [
  { value: 'people', label: 'People & Pets' },
  { value: 'home', label: 'Home' },
  { value: 'photos', label: 'Photos' },
  { value: 'documents', label: 'Documents' },
  { value: 'favorites', label: 'Favorites' },
  { value: 'collections', label: 'Albums' },
  { value: 'last_visited', label: 'Last page I visited' }
]

export function isValidPrimaryTab(value: unknown): value is UserPrimaryTab {
  return typeof value === 'string' && VALID_PRIMARY_TABS.has(value)
}

function readStorageItem(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorageItem(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

export function readStoredStartupPage(): StartupPagePreference {
  const raw = readStorageItem(STARTUP_PAGE_STORAGE_KEY)
  const isExplicit = readStorageItem(STARTUP_PAGE_EXPLICIT_KEY) === 'true'
  if (raw === 'last_visited' || isValidPrimaryTab(raw)) {
    // Migrate legacy implicit 'home' default to People & Pets unless explicitly selected.
    if (raw === 'home' && !isExplicit) {
      return 'people'
    }
    return raw
  }
  return 'people'
}

export function readStoredLastVisitedTab(): UserPrimaryTab {
  const raw = readStorageItem(LAST_VISITED_TAB_STORAGE_KEY)
  return isValidPrimaryTab(raw) ? raw : 'people'
}

export function writeStoredLastVisitedTab(tab: NavigationTab): void {
  if (!isValidPrimaryTab(tab)) return
  writeStorageItem(LAST_VISITED_TAB_STORAGE_KEY, tab)
}

export function resolveInitialNavigationTab(): NavigationTab {
  const pref = readStoredStartupPage()
  if (pref === 'last_visited') {
    return readStoredLastVisitedTab()
  }
  return isValidPrimaryTab(pref) ? pref : 'people'
}

function readStoredBool(key: string, defaultValue: boolean): boolean {
  const raw = readStorageItem(key)
  if (raw === 'true') return true
  if (raw === 'false') return false
  return defaultValue
}

function readStoredStringList(key: string): string[] {
  const raw = readStorageItem(key)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
  } catch {
    return []
  }
}

export interface AppPreferencesState {
  readonly startupPage: StartupPagePreference
  readonly showMemoriesOnHome: boolean
  readonly showRecentDocumentsOnHome: boolean
  readonly showDocumentPreviewsOnHome: boolean
  readonly dismissedSuggestions: readonly string[]
  readonly setStartupPage: (next: StartupPagePreference) => void
  readonly setShowMemoriesOnHome: (next: boolean) => void
  readonly setShowRecentDocumentsOnHome: (next: boolean) => void
  readonly setShowDocumentPreviewsOnHome: (next: boolean) => void
  readonly dismissSuggestion: (id: string) => void
  readonly restoreDismissedSuggestions: () => void
  readonly recordVisitedTab: (tab: NavigationTab) => void
}

export function useAppPreferences(): AppPreferencesState {
  const [startupPage, setStartupPageState] = useState<StartupPagePreference>(() =>
    readStoredStartupPage()
  )
  const [showMemoriesOnHome, setShowMemoriesState] = useState<boolean>(() =>
    readStoredBool(HOME_SHOW_MEMORIES_KEY, true)
  )
  const [showRecentDocumentsOnHome, setShowRecentDocumentsState] = useState<boolean>(() =>
    readStoredBool(HOME_SHOW_RECENT_DOCS_KEY, true)
  )
  const [showDocumentPreviewsOnHome, setShowDocumentPreviewsState] = useState<boolean>(() =>
    readStoredBool(HOME_SHOW_DOC_PREVIEWS_KEY, true)
  )
  const [dismissedSuggestions, setDismissedSuggestions] = useState<readonly string[]>(() =>
    readStoredStringList(HOME_DISMISSED_SUGGESTIONS_KEY)
  )

  const setStartupPage = useCallback((next: StartupPagePreference) => {
    setStartupPageState(next)
    writeStorageItem(STARTUP_PAGE_STORAGE_KEY, next)
    writeStorageItem(STARTUP_PAGE_EXPLICIT_KEY, 'true')
  }, [])

  const setShowMemoriesOnHome = useCallback((next: boolean) => {
    setShowMemoriesState(next)
    writeStorageItem(HOME_SHOW_MEMORIES_KEY, String(next))
  }, [])

  const setShowRecentDocumentsOnHome = useCallback((next: boolean) => {
    setShowRecentDocumentsState(next)
    writeStorageItem(HOME_SHOW_RECENT_DOCS_KEY, String(next))
  }, [])

  const setShowDocumentPreviewsOnHome = useCallback((next: boolean) => {
    setShowDocumentPreviewsState(next)
    writeStorageItem(HOME_SHOW_DOC_PREVIEWS_KEY, String(next))
  }, [])

  const dismissSuggestion = useCallback((id: string) => {
    setDismissedSuggestions((prev) => {
      if (prev.includes(id)) return prev
      const next = [...prev, id]
      writeStorageItem(HOME_DISMISSED_SUGGESTIONS_KEY, JSON.stringify(next))
      return next
    })
  }, [])

  const restoreDismissedSuggestions = useCallback(() => {
    setDismissedSuggestions([])
    writeStorageItem(HOME_DISMISSED_SUGGESTIONS_KEY, '[]')
  }, [])

  const recordVisitedTab = useCallback((tab: NavigationTab) => {
    writeStoredLastVisitedTab(tab)
  }, [])

  return {
    startupPage,
    showMemoriesOnHome,
    showRecentDocumentsOnHome,
    showDocumentPreviewsOnHome,
    dismissedSuggestions,
    setStartupPage,
    setShowMemoriesOnHome,
    setShowRecentDocumentsOnHome,
    setShowDocumentPreviewsOnHome,
    dismissSuggestion,
    restoreDismissedSuggestions,
    recordVisitedTab
  }
}
