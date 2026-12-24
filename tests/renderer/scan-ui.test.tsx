import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App.js'
import type { VaultApi } from '../../src/preload/index.d.js'
import type { ScanJobProgress } from '../../src/shared/validation/ipc-schemas.js'

describe('Stage 2D — Scan Job UI Integration', () => {
  let progressCallback: ((progress: ScanJobProgress) => void) | null = null

  const mockApi = (): VaultApi =>
    ({
      getAppInfo: vi.fn(async () => ({
        name: 'Personal Vault',
        version: '0.1.0',
        platform: 'win32',
        isPackaged: false
      })),
      getVaultStatus: vi.fn(async () => ({ sourceCount: 0, itemCount: 0, isReady: true })),
      setTab: vi.fn(async () => true),
      selectRoots: vi.fn(async () => ({ cancelled: false, rootPaths: ['D:/photos'] })),
      startScan: vi.fn(async () => ({
        success: true,
        job: {
          jobId: 1,
          status: 'running' as const,
          phase: 'discovery' as const,
          roots: ['D:/photos'],
          discoveredCount: 0,
          hashedCount: 0,
          totalFilesToHash: 0,
          totalBytes: 0,
          hashedBytes: 0,
          skippedCount: 0,
          errorCount: 0,
          errors: [],
          startedAtMs: 1000,
          updatedAtMs: 1000,
          completedAtMs: null
        }
      })),
      pauseScan: vi.fn(async () => ({ success: true })),
      resumeScan: vi.fn(async () => ({ success: true })),
      cancelScan: vi.fn(async () => ({ success: true })),
      getActiveScanJob: vi.fn(async () => ({ job: null })),
      getLatestScanJob: vi.fn(async () => ({ job: null })),
      dismissScanJob: vi.fn(async () => ({ success: true })),
      onScanProgress: vi.fn((cb) => {
        progressCallback = cb
        return () => {
          progressCallback = null
        }
      }),
      getDuplicateGroups: vi.fn(async () => ({
        items: [],
        totalCount: 0,
        offset: 0,
        limit: 20,
        hasMore: false
      })),
      getDuplicateGroupMembers: vi.fn(async () => ({
        sha256: 'a'.repeat(64),
        byteSize: 100,
        groupSignature: 'sig',
        reviewStatus: 'unreviewed' as const,
        preferredLocationId: null,
        hasStaleDecision: false,
        items: [],
        totalCount: 0,
        offset: 0,
        limit: 50,
        hasMore: false
      })),
      setDuplicateReview: vi.fn(async () => ({
        sha256: 'a'.repeat(64),
        byteSize: 100,
        status: 'reviewed' as const,
        preferredLocationId: null,
        groupSignature: 'sig',
        reviewedAtMs: 1000
      })),
      selectVaultDirectory: vi.fn(async () => ({ selectedDirectory: null })),
      initializeVault: vi.fn(async () => ({
        vault: {
          formatVersion: 1 as const,
          vaultId: 'v-1',
          vaultName: 'Vault',
          createdAtMs: Date.now(),
          appVersion: '0.1.0'
        }
      })),
      getActiveVault: vi.fn(async () => ({ vault: null })),
      setActiveVault: vi.fn(async () => ({
        vault: { vaultId: 'v-1', vaultPath: 'D:/vault', name: 'Vault', createdAtMs: Date.now() }
      })),
      getImportCandidates: vi.fn(async () => ({
        items: [],
        totalCount: 0,
        offset: 0,
        limit: 50,
        hasMore: false
      })),
      startImport: vi.fn(async () => ({
        job: {
          id: 'j-1',
          vaultId: 'v-1',
          status: 'running' as const,
          totalFiles: 0,
          totalBytes: 0,
          copiedFiles: 0,
          copiedBytes: 0,
          verifiedFiles: 0,
          failedFiles: 0,
          startedAtMs: Date.now()
        }
      })),
      pauseImport: vi.fn(async () => ({ success: true })),
      resumeImport: vi.fn(async () => ({ success: true })),
      cancelImport: vi.fn(async () => ({ success: true })),
      getActiveImportJob: vi.fn(async () => ({ job: null })),
      getLatestImportJob: vi.fn(async () => ({ job: null })),
      onImportProgress: vi.fn(() => () => {}),
      getPhotosPage: vi.fn(async () => ({
        items: [],
        totalCount: 0,
        offset: 0,
        limit: 50,
        hasMore: false
      })),
      getThumbnail: vi.fn(async () => ({
        status: 'missing' as const,
        locationId: 1,
        reason: 'mock'
      })),
      cancelThumbnail: vi.fn(async () => ({ success: true, locationId: 1 })),
      getPhotosDiagnostics: vi.fn(async () => ({
        activeWorkers: 0,
        queuedJobs: 0,
        totalDecodes: 0,
        cacheHits: 0,
        cacheMisses: 0
      }))
    }) as unknown as VaultApi

  beforeEach(() => {
    window.localStorage.clear()
    window.localStorage.setItem('pv.preferences.startupPage', 'home')
    window.localStorage.setItem('pv.preferences.startupPageExplicit', 'true')
    window.localStorage.setItem(
      'pv.consumer.features.v1',
      JSON.stringify({
        onboardingStatus: 'skipped',
        photoSearchEnabled: false,
        peoplePetsEnabled: false,
        documentSearchEnabled: false,
        scannedOcrEnabled: false
      })
    )
    progressCallback = null
    window.api = mockApi()
  })

  afterEach(() => {
    Reflect.deleteProperty(window, 'api')
  })

  const mount = async () => {
    await act(async () => {
      render(<App />)
    })
  }

  it('renders a button to select source folders in the empty state', async () => {
    await mount()
    const selectBtn = screen.getByRole('button', { name: /add photos and documents/i })
    expect(selectBtn).toBeInTheDocument()
  })

  it('selects source roots and allows starting a scan', async () => {
    await mount()
    const selectBtn = screen.getByRole('button', { name: /add photos and documents/i })

    await act(async () => {
      fireEvent.click(selectBtn)
    })

    expect(window.api.selectRoots).toHaveBeenCalled()
    expect(screen.getByText('D:/photos')).toBeInTheDocument()

    const startBtn = screen.getByRole('button', { name: /scan and set up smart search/i })
    await act(async () => {
      fireEvent.click(startBtn)
    })

    expect(window.api.startScan).toHaveBeenCalledWith({ roots: ['D:/photos'] })
  })

  it('keeps earlier folders when adding another folder or cancelling the picker', async () => {
    vi.mocked(window.api.selectRoots)
      .mockResolvedValueOnce({ cancelled: false, rootPaths: ['D:/photos'] })
      .mockResolvedValueOnce({ cancelled: false, rootPaths: ['D:/photos', 'D:/documents'] })
      .mockResolvedValueOnce({ cancelled: true, rootPaths: [] })
    await mount()
    for (const label of [/add photos and documents/i, /add more folders/i, /add more folders/i]) {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: label })))
    }
    expect(screen.getAllByText('D:/photos')).toHaveLength(1)
    expect(screen.getByText('D:/documents')).toBeInTheDocument()
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    )
    expect(window.api.startScan).toHaveBeenCalledWith({ roots: ['D:/photos', 'D:/documents'] })
  })

  it('offers optional search setup before starting a scan', async () => {
    let indexing = false
    const startSemanticIndexing = vi.fn(async () => {
      indexing = true
    })
    const downloadSemanticModel = vi.fn().mockResolvedValue({ state: 'ready' })
    Object.assign(window.api, {
      getPhotosPage: vi.fn().mockResolvedValue({ totalCount: 1 }),
      getSemanticModelStatus: vi.fn().mockResolvedValue({ state: 'missing' }),
      getSemanticIndexProgress: vi.fn(async () => ({
        status: indexing ? 'running' : 'idle',
        currentIndexedPhotos: 0,
        totalCatalogPhotos: 1,
        totalPhotos: 1,
        processedPhotos: 0
      })),
      downloadSemanticModel,
      startSemanticIndexing,
      getDocumentsPage: vi.fn()
    })
    await mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /add photos and documents/i }))
    })
    expect(screen.getByText(/choose how you want to search/i)).toBeInTheDocument()
    expect(screen.getByText(/basic search/i)).toBeInTheDocument()
    expect(screen.getAllByTestId('scan-originals-reassurance')).toHaveLength(1)
    expect(screen.getByText(/dog on a beach/i)).toBeInTheDocument()
    expect(screen.getByText(/phrase from a lease/i)).toBeInTheDocument()
    expect(screen.getAllByText('Recommended')).toHaveLength(2)

    const photos = screen.getByRole('checkbox', { name: /smart photo search/i })
    const documents = screen.getByRole('checkbox', { name: /smart document search/i })
    expect(photos).toBeChecked()
    expect(documents).toBeChecked()

    // Unchecking both switches button label to Scan
    await act(async () => fireEvent.click(photos))
    await act(async () => fireEvent.click(documents))
    expect(screen.getByRole('button', { name: /^scan$/i })).toBeInTheDocument()
    expect(
      screen.getByText(/turn on smart search later from search without repeating folder setup/i)
    ).toBeInTheDocument()

    // Re-checking Photos switches button back to Scan and set up Smart Search
    await act(async () => fireEvent.click(photos))
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    )
    expect(screen.getByText('Photo search setup will start after the scan.')).toBeInTheDocument()
    expect(downloadSemanticModel).not.toHaveBeenCalled()
    const started = await vi.mocked(window.api.startScan).mock.results[0]?.value
    await act(async () => {
      progressCallback?.({ ...started.job!, status: 'completed', updatedAtMs: 2000 })
    })
    expect(downloadSemanticModel).toHaveBeenCalledOnce()
    expect(startSemanticIndexing).toHaveBeenCalledOnce()
    expect(window.api.getDocumentsPage).not.toHaveBeenCalled()
    expect(
      screen.getByRole('progressbar', { name: /preparing photos for search/i })
    ).toBeInTheDocument()
  })

  it('displays real-time progress, counters, and pause/cancel controls when a job is active', async () => {
    await mount()

    // Simulate progress event from main
    await act(async () => {
      progressCallback?.({
        jobId: 1,
        status: 'running',
        phase: 'hashing',
        roots: ['D:/photos'],
        discoveredCount: 100,
        hashedCount: 40,
        totalFilesToHash: 100,
        totalBytes: 500000,
        hashedBytes: 200000,
        skippedCount: 5,
        errorCount: 0,
        currentPath: 'D:/photos/vacation.jpg',
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: null
      })
    })

    const progressbar = screen.getByRole('progressbar')
    expect(progressbar).toBeInTheDocument()
    expect(progressbar).toHaveAttribute('aria-valuenow', '40')

    expect(screen.getByText(/40 \/ 100/)).toBeInTheDocument()
    expect(screen.getByText(/vacation\.jpg/)).toBeInTheDocument()

    const pauseBtn = screen.getByRole('button', { name: /pause/i })
    const cancelBtn = screen.getByRole('button', { name: /cancel/i })
    expect(pauseBtn).toBeInTheDocument()
    expect(cancelBtn).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(pauseBtn)
    })
    expect(window.api.pauseScan).toHaveBeenCalledWith(1)
  })

  it('renders recovery alert and resume button when an interrupted job is detected', async () => {
    window.api.getActiveScanJob = vi.fn(async () => ({
      job: {
        jobId: 42,
        status: 'interrupted' as const,
        phase: 'hashing' as const,
        roots: ['D:/photos'],
        discoveredCount: 50,
        hashedCount: 20,
        totalFilesToHash: 50,
        totalBytes: 100000,
        hashedBytes: 40000,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: null
      }
    }))

    await mount()

    expect(screen.getByRole('alert')).toHaveTextContent(/interrupted/i)
    const resumeBtn = screen.getByRole('button', { name: /resume/i })
    expect(resumeBtn).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(resumeBtn)
    })
    expect(window.api.resumeScan).toHaveBeenCalledWith(42)
  })

  it('displays errors visibly and never presents partial work as complete', async () => {
    await mount()

    await act(async () => {
      progressCallback?.({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/photos'],
        discoveredCount: 10,
        hashedCount: 9,
        totalFilesToHash: 10,
        totalBytes: 50000,
        hashedBytes: 45000,
        skippedCount: 0,
        errorCount: 1,
        errors: [
          {
            path: 'D:/photos/locked.jpg',
            code: 'permission_denied',
            message: 'EACCES: permission denied',
            phase: 'hashing'
          }
        ],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
    })

    expect(screen.getByText(/permission_denied/i)).toBeInTheDocument()
    expect(screen.getByText(/locked\.jpg/)).toBeInTheDocument()

    // Must report 90%, NOT force 100%
    const progressbar = screen.getByRole('progressbar')
    expect(progressbar).toHaveAttribute('aria-valuenow', '90')

    // Must display honest status text reflecting errors, not a clean success
    expect(screen.getAllByText(/completed with errors/i).length).toBeGreaterThanOrEqual(1)
  })

  it('restores latest terminal job on startup when no active job exists and supports dismissal', async () => {
    const terminalJob: ScanJobProgress = {
      jobId: 42,
      status: 'completed',
      phase: 'completed',
      roots: ['D:/photos'],
      discoveredCount: 5,
      hashedCount: 4,
      totalFilesToHash: 5,
      totalBytes: 5000,
      hashedBytes: 4000,
      skippedCount: 0,
      errorCount: 1,
      errorMessage: '1 file(s) encountered errors during scan',
      errors: [
        {
          path: 'D:/photos/bad.jpg',
          code: 'eacces',
          message: 'Permission denied',
          phase: 'hashing'
        }
      ],
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 2000
    }

    const dismissMock = vi.fn(async () => ({ success: true }))
    window.api = {
      ...mockApi(),
      getActiveScanJob: vi.fn(async () => ({ job: null })),
      getLatestScanJob: vi.fn(async () => ({ job: terminalJob })),
      dismissScanJob: dismissMock
    } as unknown as VaultApi

    await mount()

    // Persisted "Completed with errors" terminal state is restored
    expect(screen.getAllByText(/completed with errors/i).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/1 file\(s\) encountered errors/i)).toBeInTheDocument()

    // Continue to library button is present and dismisses the terminal card
    const dismissBtn = screen.getByRole('button', { name: /continue to library/i })
    expect(dismissBtn).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(dismissBtn)
    })

    expect(dismissMock).toHaveBeenCalledWith(42)
    // After dismissal, the terminal card is removed
    expect(screen.queryByText(/completed with errors/i)).not.toBeInTheDocument()
  })

  it('prioritizes active/interrupted jobs over latest terminal jobs on startup', async () => {
    const interruptedJob: ScanJobProgress = {
      jobId: 10,
      status: 'interrupted',
      phase: 'hashing',
      roots: ['D:/photos'],
      discoveredCount: 10,
      hashedCount: 5,
      totalFilesToHash: 10,
      totalBytes: 10000,
      hashedBytes: 5000,
      skippedCount: 0,
      errorCount: 0,
      errors: [],
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: null
    }

    const terminalJob: ScanJobProgress = {
      jobId: 9,
      status: 'completed',
      phase: 'completed',
      roots: ['D:/photos'],
      discoveredCount: 5,
      hashedCount: 5,
      totalFilesToHash: 5,
      totalBytes: 5000,
      hashedBytes: 5000,
      skippedCount: 0,
      errorCount: 0,
      errors: [],
      startedAtMs: 500,
      updatedAtMs: 800,
      completedAtMs: 800
    }

    window.api = {
      ...mockApi(),
      getActiveScanJob: vi.fn(async () => ({ job: interruptedJob })),
      getLatestScanJob: vi.fn(async () => ({ job: terminalJob }))
    } as unknown as VaultApi

    await mount()

    // Interrupted job must be shown, with resume button
    expect(screen.getAllByText(/interrupted/i).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByRole('button', { name: /resume scan/i })).toBeInTheDocument()
  })
})
