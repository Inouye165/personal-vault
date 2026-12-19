// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPanel } from '../../src/renderer/src/components/SettingsPanel'
import { App } from '../../src/renderer/src/App'
import type { AppPreferencesState } from '../../src/renderer/src/hooks/useAppPreferences'

const TEST_PREFS: AppPreferencesState = {
  startupPage: 'home',
  showMemoriesOnHome: true,
  showRecentDocumentsOnHome: true,
  showDocumentPreviewsOnHome: true,
  dismissedSuggestions: [],
  setStartupPage: vi.fn(),
  setShowMemoriesOnHome: vi.fn(),
  setShowRecentDocumentsOnHome: vi.fn(),
  setShowDocumentPreviewsOnHome: vi.fn(),
  dismissSuggestion: vi.fn(),
  restoreDismissedSuggestions: vi.fn(),
  recordVisitedTab: vi.fn()
}

describe('Settings Backup Truthfulness, Restore Memories, and Duplicate Review Transitions', () => {
  const originalApi = window.api

  beforeEach(() => {
    window.localStorage.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    window.api = originalApi
  })

  it('does not show green protected status when getBackupSummary fails/returns null and invokes restore memories', async () => {
    const onRestoreHiddenMemories = vi.fn().mockResolvedValue(undefined)
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getBackupSummary: vi.fn().mockRejectedValue(new Error('summary unavailable')),
      listBackupDestinations: vi.fn().mockResolvedValue([
        {
          id: 1,
          destinationKey: 'local:dest',
          providerType: 'local_directory',
          displayName: 'Drive',
          isEnabled: true,
          lastVerifiedAtMs: Date.now(),
          createdAtMs: 1,
          updatedAtMs: 1
        }
      ]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [] }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null)
    }

    await act(async () => {
      render(
        <SettingsPanel
          sourceCount={1}
          preferences={TEST_PREFS}
          theme="light"
          onSelectTheme={vi.fn()}
          onOpenBackupRestore={vi.fn()}
          onBrowseAllFiles={vi.fn()}
          onOpenReviewDuplicates={vi.fn()}
          onOpenReviewBursts={vi.fn()}
          onRestoreHiddenMemories={onRestoreHiddenMemories}
        />
      )
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-cat-backup'))
    })

    const card = screen.getByTestId('settings-backup-card')
    expect(card.querySelector('.settings-backup-status--success')).toBeNull()
    expect(card.textContent).toMatch(/check backup status/i)

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-cat-general'))
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-restore-memories-btn'))
    })
    expect(onRestoreHiddenMemories).toHaveBeenCalledTimes(1)
  })

  it('hides SettingsPanel when opening Review Duplicates from Settings and restores Settings on Back', async () => {
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getAppInfo: vi.fn().mockResolvedValue({
        name: 'Personal Vault',
        version: '0.1.0',
        platform: 'win32',
        isPackaged: false
      }),
      getVaultStatus: vi.fn().mockResolvedValue({ sourceCount: 1, itemCount: 5, isReady: true }),
      setTab: vi.fn().mockResolvedValue(true),
      homeGetOverview: vi.fn().mockResolvedValue({
        libraryState: 'populated',
        sourceCount: 1,
        itemCount: 5,
        unavailableSources: [],
        isRecoveredCatalog: false,
        peopleRow: {
          namedIdentities: [],
          totalNamedCount: 0,
          unnamedGroupCount: 0,
          needsReviewCount: 0,
          recognitionEnabled: false,
          recognitionModelReady: false
        },
        recentMedia: {
          datedItems: [],
          recentlyAddedItems: [],
          totalMediaCount: 5,
          unknownCaptureDateCount: 0
        },
        backupStatus: {
          state: 'not_configured',
          headline: 'Set up backup',
          detail: 'Set up backup',
          actionLabel: 'Set up backup',
          catalogedItemCount: 5,
          verifiedVaultCopyCount: 0,
          backedUpVaultCopyCount: 0,
          unprotectedItemCount: 5,
          lastVerifiedAtMs: null,
          hasConfiguredDestination: false,
          activeJobProgressText: null
        },
        suggestions: []
      }),
      homeGetSecondary: vi.fn().mockResolvedValue({
        memories: [],
        recentDocuments: [],
        totalDocumentCount: 0
      }),
      homeRestoreMemories: vi.fn().mockResolvedValue({ success: true }),
      getBackupSummary: vi.fn().mockResolvedValue(null),
      listBackupDestinations: vi.fn().mockResolvedValue([]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 1, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getActiveScanJob: vi.fn().mockResolvedValue({ job: null }),
      getLatestScanJob: vi.fn().mockResolvedValue({ job: null, errorSummary: { total: 0 } }),
      getDuplicateGroups: vi.fn().mockResolvedValue({
        groups: [],
        totalCount: 0,
        unhashedFileCount: 0,
        hasMore: false
      }),
      getUnhashedCount: vi.fn().mockResolvedValue({ unhashedCount: 0, unhashedIds: [] }),
      getSimilarityProgress: vi.fn().mockResolvedValue({ status: 'idle' }),
      onSimilarityProgress: vi.fn(() => () => {}),
      getUpdateState: vi.fn().mockResolvedValue({ configured: false, status: 'idle' }),
      onUpdateState: vi.fn(() => () => {}),
      onScanProgress: vi.fn(() => () => {}),
      getSemanticModelStatus: vi.fn().mockResolvedValue({ state: 'missing' }),
      getSemanticIndexProgress: vi.fn().mockResolvedValue({ status: 'idle' }),
      getDocSemanticModelStatus: vi.fn().mockResolvedValue({ state: 'missing' }),
      getDocumentSemanticProgress: vi.fn().mockResolvedValue({ status: 'idle' }),
      getDocumentExtractionProgress: vi.fn().mockResolvedValue({ status: 'idle' }),
      getOcrModelStatus: vi.fn().mockResolvedValue({ state: 'missing' }),
      getDocumentOcrProgress: vi.fn().mockResolvedValue({ status: 'idle' }),
      getDocumentClassificationProgress: vi.fn().mockResolvedValue({ status: 'idle' }),
      onMediaLibraryUpdated: vi.fn(() => () => {})
    }

    await act(async () => {
      render(<App />)
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-settings'))
    })
    expect(screen.getByTestId('settings-panel')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-review-duplicates-btn'))
    })

    expect(screen.queryByTestId('settings-panel')).toBeNull()
    const backBtn = screen.getByRole('button', { name: /back to settings/i })
    expect(backBtn).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(backBtn)
    })
    expect(screen.getByTestId('settings-panel')).toBeInTheDocument()
  })
})
