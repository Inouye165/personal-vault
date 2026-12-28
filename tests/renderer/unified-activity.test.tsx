import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Header } from '../../src/renderer/src/components/Header'
import {
  UNIFIED_ACTIVITY_POLL_INTERVAL_MS,
  useUnifiedActivity,
  type UnifiedActivityState
} from '../../src/renderer/src/hooks/useUnifiedActivity'
import type { VaultApi } from '../../src/preload/index.d'
import type {
  BackupJobRecordDto,
  BackupVerifyProgressEvent
} from '../../src/shared/validation/backup-ipc-schemas'
import type {
  NavigationTab,
  ScanJobProgress,
  SemanticIndexProgressResponse
} from '../../src/shared/validation/ipc-schemas'

function makeScanJob(overrides: Partial<ScanJobProgress> = {}): ScanJobProgress {
  return {
    jobId: 42,
    status: 'running',
    phase: 'hashing',
    roots: ['D:/Photos'],
    discoveredCount: 20,
    hashedCount: 10,
    totalFilesToHash: 20,
    totalBytes: 2000,
    hashedBytes: 1000,
    skippedCount: 0,
    errorCount: 0,
    errors: [],
    startedAtMs: 1000,
    updatedAtMs: 2000,
    completedAtMs: null,
    ...overrides
  }
}

function makeBackupJob(overrides: Partial<BackupJobRecordDto> = {}): BackupJobRecordDto {
  return {
    id: 'bk-1',
    destinationId: 'dest-1',
    snapshotId: '2026-12-28T00-00-00Z',
    repositoryId: 'repo-1',
    status: 'running',
    pauseReason: null,
    stagingDir: null,
    verificationScope: null,
    totalObjectCount: 10,
    completedObjectCount: 5,
    writtenChunkCount: 0,
    reusedChunkCount: 0,
    totalLogicalBytes: 1000,
    totalStoredBytes: 800,
    transferredBytes: 500,
    manifestSha256: null,
    abandonedFromJobId: null,
    errorCode: null,
    errorMessage: null,
    createdAtMs: 1000,
    startedAtMs: 1000,
    updatedAtMs: 3000,
    completedAtMs: null,
    ...overrides
  }
}

function makeSemanticProgress(
  overrides: Partial<SemanticIndexProgressResponse> = {}
): SemanticIndexProgressResponse {
  return {
    jobId: 'sem-1',
    status: 'paused',
    modelId: 'clip',
    modelCommit: 'abc',
    preprocessingVersion: 'v1',
    totalPhotos: 40,
    processedPhotos: 10,
    reusedPhotos: 0,
    unsupportedPhotos: 0,
    failedPhotos: 0,
    pendingPhotos: 30,
    totalCatalogPhotos: 40,
    currentIndexedPhotos: 10,
    startedAtMs: 1000,
    updatedAtMs: 4000,
    completedAtMs: null,
    lastError: null,
    ...overrides
  }
}

function HeaderHarness({
  api,
  initialTab = 'home',
  onOpenDetails
}: {
  api: Partial<VaultApi>
  initialTab?: NavigationTab
  onOpenDetails?: (tab: NavigationTab, taskId: string) => void
}) {
  const activity = useUnifiedActivity(api)
  return (
    <Header
      searchQuery=""
      onSearchChange={() => {}}
      state={{
        phase: 'ready',
        appInfo: {
          name: 'Personal Vault',
          version: '0.1.4',
          platform: 'win32',
          isPackaged: false
        },
        vaultStatus: { sourceCount: 1, itemCount: 10, isReady: true }
      }}
      currentTab={initialTab}
      activity={activity}
      onOpenActivityDetails={onOpenDetails}
    />
  )
}

function ActivityStateProbe({
  api,
  onState
}: {
  api: Partial<VaultApi>
  onState: (state: UnifiedActivityState) => void
}) {
  const state = useUnifiedActivity(api)
  onState(state)
  return null
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Unified Background Activity (B4)', () => {
  it('shows calm Activity indicator and empty state when nothing is running', async () => {
    const api: Partial<VaultApi> = {
      getActiveScanJob: vi.fn(async () => ({ job: null })),
      getLatestScanJob: vi.fn(async () => ({ job: null }))
    }

    render(<HeaderHarness api={api} />)
    const trigger = await screen.findByTestId('activity-indicator-btn')
    expect(trigger).toHaveTextContent('Activity')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('activity-empty-state')).toHaveTextContent(
      'Nothing running right now'
    )
  })

  it('degrades gracefully when window.api omits optional methods', async () => {
    const api = {} as Partial<VaultApi>
    render(<HeaderHarness api={api} />)
    const trigger = await screen.findByTestId('activity-indicator-btn')
    fireEvent.click(trigger)
    expect(screen.getByTestId('activity-empty-state')).toHaveTextContent(
      'Nothing running right now'
    )
  })

  it('maps all 7 plain-language states accurately and treats interrupted jobs as Needs attention', async () => {
    let verifyListener: ((event: BackupVerifyProgressEvent) => void) | null = null
    const api: Partial<VaultApi> = {
      // waiting
      getActiveBackupJob: vi.fn(async () =>
        makeBackupJob({ status: 'queued_destination_unavailable', updatedAtMs: 7000 })
      ),
      // working (indeterminate discovery scan — no fake percent)
      getActiveScanJob: vi.fn(async () => ({
        job: makeScanJob({
          status: 'running',
          phase: 'discovery',
          discoveredCount: 15,
          totalFilesToHash: 0,
          hashedCount: 0,
          updatedAtMs: 6000
        })
      })),
      // paused
      getSemanticIndexProgress: vi.fn(async () =>
        makeSemanticProgress({ status: 'paused', updatedAtMs: 5000 })
      ),
      // completed
      getActiveImportJob: vi.fn(async () => ({
        job: {
          id: 'imp-1',
          vaultId: 'v-1',
          status: 'completed' as const,
          totalFiles: 5,
          totalBytes: 500,
          copiedFiles: 5,
          copiedBytes: 500,
          verifiedFiles: 5,
          failedFiles: 0,
          startedAtMs: 1000,
          completedAtMs: 4000
        }
      })),
      // completed_with_skipped
      getPhotoMetadataProgress: vi.fn(async () => ({
        jobId: 'meta-1',
        status: 'completed' as const,
        parserRecipeVersion: 'v1',
        totalPhotos: 10,
        processedPhotos: 10,
        extractedPhotos: 8,
        absentMetadataPhotos: 0,
        reusedPhotos: 0,
        unsupportedPhotos: 1,
        failedPhotos: 1,
        unavailablePhotos: 0,
        pendingPhotos: 0,
        startedAtMs: 1000,
        updatedAtMs: 3500,
        completedAtMs: 3500,
        lastError: null,
        coverage: {
          parserRecipeVersion: 'v1',
          totalPhotos: 10,
          extractedCount: 8,
          noMetadataCount: 0,
          unsupportedCount: 1,
          failedCount: 1,
          unavailableCount: 0,
          staleCount: 0,
          unprocessedCount: 0
        }
      })),
      // cancelled
      getPeopleIndexProgress: vi.fn(async () => ({
        jobId: 'ppl-1',
        status: 'cancelled' as const,
        scopeMode: 'all' as const,
        totalPhotos: 10,
        processedPhotos: 3,
        reusedPhotos: 0,
        analyzedPhotos: 3,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        detectedFaces: 1,
        detectedPets: 0,
        coverageAnalyzed: 3,
        coverageTotalEligible: 10,
        executionProviderUsed: 'cpu',
        errorMessage: null,
        updatedAtMs: 3000
      })),
      // needs_attention (interrupted across restart)
      getDocumentOcrProgress: vi.fn(async () => ({
        jobId: 'ocr-1',
        status: 'interrupted' as const,
        scopeKind: 'ocr_needed' as const,
        recipeVersion: 'v1',
        ocrModelId: 'ocr',
        ocrModelManifestSha256: 'abc',
        ocrLanguage: 'eng',
        totalItems: 8,
        processedItems: 2,
        extractedItems: 2,
        noTextItems: 0,
        passwordProtectedItems: 0,
        unsupportedItems: 0,
        failedItems: 0,
        truncatedItems: 0,
        reusedItems: 0,
        skippedStaleItems: 0,
        pendingItems: 6,
        activeFileLocationId: null,
        startedAtMs: 1000,
        updatedAtMs: 2500,
        completedAtMs: null,
        lastError: null,
        coverageReady: true,
        coverageRefreshing: false,
        coverage: {
          totalDocuments: 8,
          ocrNeededDocuments: 6,
          notProcessedDocuments: 6,
          extractedDocuments: 2,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0,
          selectedImageOcrCount: 0
        }
      })),
      onBackupVerifyProgress: vi.fn((cb) => {
        verifyListener = cb
        return () => {
          verifyListener = null
        }
      })
    }

    render(<HeaderHarness api={api} />)

    await waitFor(() => {
      expect(screen.getByTestId('activity-indicator-btn')).toHaveTextContent('Working · 2')
    })

    fireEvent.click(screen.getByTestId('activity-indicator-btn'))
    const panel = screen.getByTestId('activity-panel')

    expect(within(panel).getByTestId('activity-task-backup')).toHaveTextContent('Waiting')
    expect(within(panel).getByTestId('activity-task-scan')).toHaveTextContent('Working')
    expect(within(panel).getByTestId('activity-task-scan')).toHaveTextContent('Working…')
    expect(within(panel).getByTestId('activity-task-scan')).not.toHaveTextContent('%')
    expect(within(panel).getByTestId('activity-task-photo_semantic')).toHaveTextContent('Paused')
    expect(within(panel).getByTestId('activity-task-import')).toHaveTextContent('Completed')
    expect(within(panel).getByTestId('activity-task-photo_metadata')).toHaveTextContent(
      'Completed with skipped files'
    )
    expect(within(panel).getByTestId('activity-task-people')).toHaveTextContent('Cancelled')
    expect(within(panel).getByTestId('activity-task-doc_ocr')).toHaveTextContent('Needs attention')
    expect(within(panel).getByTestId('activity-task-doc_ocr')).toHaveTextContent(
      'Interrupted when the app closed'
    )

    // Non-interruptible backup verify event has NO Pause/Resume/Cancel buttons.
    act(() => {
      verifyListener?.({
        snapshotId: 'snap-1',
        phase: 'checking_files',
        statusText: 'Checking backup files…',
        unit: 'unknown',
        completedCount: 0,
        totalCount: null,
        verifiedBytes: 0,
        totalBytes: null
      })
    })
    const verifyRow = within(panel).getByTestId('activity-task-backup_verify')
    expect(verifyRow).toHaveTextContent('Working…')
    expect(verifyRow).not.toHaveTextContent('%')
    expect(within(verifyRow).queryByRole('button', { name: /pause/i })).not.toBeInTheDocument()
    expect(within(verifyRow).queryByRole('button', { name: /cancel/i })).not.toBeInTheDocument()
    expect(within(verifyRow).queryByRole('button', { name: /resume/i })).not.toBeInTheDocument()
  })

  it('safely gates Pause/Resume/Cancel/Retry buttons to supported handlers only', async () => {
    const cancelScan = vi.fn(async () => ({ success: true }))
    const api: Partial<VaultApi> = {
      getActiveScanJob: vi.fn(async () => ({ job: makeScanJob({ status: 'running' }) })),
      // Only cancelScan is wired; pauseScan is intentionally omitted.
      cancelScan,
      getVideoVisualCoverage: vi.fn(async () => ({
        totalVideos: 4,
        indexedVideos: 1,
        pendingVideos: 2,
        totalKeyframes: 10,
        pendingIdentityVideos: 0,
        failedIdentityVideos: 1,
        pendingHumanVideos: 0,
        pendingPetVideos: 0
      }))
    }

    render(<HeaderHarness api={api} onOpenDetails={vi.fn()} />)
    fireEvent.click(await screen.findByTestId('activity-indicator-btn'))

    const scanRow = await screen.findByTestId('activity-task-scan')
    expect(within(scanRow).getByRole('button', { name: /cancel/i })).toBeInTheDocument()
    expect(within(scanRow).queryByRole('button', { name: /pause/i })).not.toBeInTheDocument()
    expect(within(scanRow).getByRole('button', { name: /details/i })).toBeInTheDocument()

    // Read-only video task has zero control buttons, only Details.
    const videoRow = within(screen.getByTestId('activity-panel')).getByTestId('activity-task-video')
    expect(within(videoRow).queryByRole('button', { name: /pause/i })).not.toBeInTheDocument()
    expect(within(videoRow).queryByRole('button', { name: /cancel/i })).not.toBeInTheDocument()
    expect(within(videoRow).queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
    expect(within(videoRow).getByRole('button', { name: /details/i })).toBeInTheDocument()

    fireEvent.click(within(scanRow).getByRole('button', { name: /cancel/i }))
    await waitFor(() => {
      expect(cancelScan).toHaveBeenCalledWith(42)
    })
  })

  it('closes on Escape and restores focus to the trigger button', async () => {
    const api: Partial<VaultApi> = {
      getActiveScanJob: vi.fn(async () => ({ job: null })),
      getLatestScanJob: vi.fn(async () => ({ job: null }))
    }

    render(<HeaderHarness api={api} />)
    const trigger = await screen.findByTestId('activity-indicator-btn')
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.getByTestId('activity-panel')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('activity-panel')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)
  })

  it('prevents polling storms when idle and uses single-flight bounded polling when active', async () => {
    vi.useFakeTimers()
    let resolveActive: ((v: { job: ScanJobProgress | null }) => void) | null = null
    const getActiveScanJob = vi.fn(
      () =>
        new Promise<{ job: ScanJobProgress | null }>((resolve) => {
          resolveActive = resolve
        })
    )

    let latestState: UnifiedActivityState | null = null
    render(
      <ActivityStateProbe
        api={{ getActiveScanJob }}
        onState={(s) => {
          latestState = s
        }}
      />
    )

    // Initial mount fires exactly one call (after microtask dispatch).
    await act(async () => {
      await Promise.resolve()
    })
    expect(getActiveScanJob).toHaveBeenCalledTimes(1)

    // Calling refresh while a request is in flight does NOT launch a duplicate request.
    await act(async () => {
      void latestState!.refresh()
      void latestState!.refresh()
    })
    expect(getActiveScanJob).toHaveBeenCalledTimes(1)

    // Resolve as idle -> advancing time must NOT poll repeatedly.
    await act(async () => {
      resolveActive?.({ job: null })
      await Promise.resolve()
    })
    await act(async () => {
      vi.advanceTimersByTime(UNIFIED_ACTIVITY_POLL_INTERVAL_MS * 4)
      await Promise.resolve()
    })
    expect(getActiveScanJob).toHaveBeenCalledTimes(1)

    // Open panel -> starts bounded polling at UNIFIED_ACTIVITY_POLL_INTERVAL_MS.
    getActiveScanJob.mockImplementation(async () => ({ job: null }))
    await act(async () => {
      latestState!.setIsPanelOpen(true)
    })
    await act(async () => {
      vi.advanceTimersByTime(UNIFIED_ACTIVITY_POLL_INTERVAL_MS)
      await Promise.resolve()
    })
    expect(getActiveScanJob).toHaveBeenCalledTimes(2)
  })

  it('persists activity state across tab navigation without resetting tasks', async () => {
    let scanListener: ((p: ScanJobProgress) => void) | null = null
    const api: Partial<VaultApi> = {
      getActiveScanJob: vi.fn(async () => ({ job: null })),
      onScanProgress: vi.fn((cb) => {
        scanListener = cb
        return () => {
          scanListener = null
        }
      })
    }

    function PersistentApp({ tab }: { tab: NavigationTab }) {
      const activity = useUnifiedActivity(api)
      return (
        <Header
          searchQuery=""
          onSearchChange={() => {}}
          state={{
            phase: 'ready',
            appInfo: {
              name: 'Personal Vault',
              version: '0.1.4',
              platform: 'win32',
              isPackaged: false
            },
            vaultStatus: { sourceCount: 1, itemCount: 10, isReady: true }
          }}
          currentTab={tab}
          activity={activity}
        />
      )
    }

    const { rerender } = render(<PersistentApp tab="home" />)
    await act(async () => {
      scanListener?.(makeScanJob({ status: 'running', hashedCount: 5, totalFilesToHash: 20 }))
    })
    expect(screen.getByTestId('activity-indicator-btn')).toHaveTextContent('Working · 1')

    rerender(<PersistentApp tab="photos" />)
    expect(screen.getByTestId('activity-indicator-btn')).toHaveTextContent('Working · 1')

    rerender(<PersistentApp tab="documents" />)
    expect(screen.getByTestId('activity-indicator-btn')).toHaveTextContent('Working · 1')
  })

  it('computes honest percentage only when total > 0 and measured', async () => {
    let scanListener: ((p: ScanJobProgress) => void) | null = null
    const api: Partial<VaultApi> = {
      getActiveScanJob: vi.fn(async () => ({ job: null })),
      onScanProgress: vi.fn((cb) => {
        scanListener = cb
        return () => {
          scanListener = null
        }
      })
    }

    render(<HeaderHarness api={api} />)
    await act(async () => {
      scanListener?.(
        makeScanJob({
          status: 'running',
          phase: 'hashing',
          hashedCount: 5,
          totalFilesToHash: 20
        })
      )
    })

    fireEvent.click(screen.getByTestId('activity-indicator-btn'))
    const scanRow = screen.getByTestId('activity-task-scan')
    expect(scanRow).toHaveTextContent('5 / 20 (25%)')
    const progress = within(scanRow).getByRole('progressbar')
    expect(progress).toHaveAttribute('value', '25')
    expect(progress).toHaveAttribute('max', '100')
  })
})
