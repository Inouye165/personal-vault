import { afterEach, describe, expect, it } from 'vitest'
import {
  readStoredLastVisitedTab,
  readStoredStartupPage,
  resolveInitialNavigationTab,
  STARTUP_PAGE_EXPLICIT_KEY,
  STARTUP_PAGE_STORAGE_KEY,
  LAST_VISITED_TAB_STORAGE_KEY
} from '../../src/renderer/src/hooks/useAppPreferences'

describe('People & Pets default landing page (1A)', () => {
  afterEach(() => {
    window.localStorage.clear()
  })

  it('defaults fresh profiles to People & Pets', () => {
    expect(readStoredStartupPage()).toBe('people')
    expect(readStoredLastVisitedTab()).toBe('people')
    expect(resolveInitialNavigationTab()).toBe('people')
  })

  it('migrates legacy implicit "home" default without explicit flag to People & Pets', () => {
    window.localStorage.setItem(STARTUP_PAGE_STORAGE_KEY, 'home')
    expect(readStoredStartupPage()).toBe('people')
    expect(resolveInitialNavigationTab()).toBe('people')
  })

  it('preserves an explicit user choice of Home', () => {
    window.localStorage.setItem(STARTUP_PAGE_STORAGE_KEY, 'home')
    window.localStorage.setItem(STARTUP_PAGE_EXPLICIT_KEY, 'true')
    expect(readStoredStartupPage()).toBe('home')
    expect(resolveInitialNavigationTab()).toBe('home')
  })

  it('preserves explicit Photos, Documents, and last_visited preferences', () => {
    window.localStorage.setItem(STARTUP_PAGE_STORAGE_KEY, 'photos')
    window.localStorage.setItem(STARTUP_PAGE_EXPLICIT_KEY, 'true')
    expect(resolveInitialNavigationTab()).toBe('photos')

    window.localStorage.setItem(STARTUP_PAGE_STORAGE_KEY, 'last_visited')
    window.localStorage.setItem(LAST_VISITED_TAB_STORAGE_KEY, 'documents')
    expect(resolveInitialNavigationTab()).toBe('documents')
  })

  it('falls back to People & Pets when last_visited has no valid stored tab', () => {
    window.localStorage.setItem(STARTUP_PAGE_STORAGE_KEY, 'last_visited')
    window.localStorage.setItem(LAST_VISITED_TAB_STORAGE_KEY, 'not-a-tab')
    expect(resolveInitialNavigationTab()).toBe('people')
  })
})
