import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { TestModeBanner } from '../../src/renderer/src/components/TestModeBanner'

describe('TestModeBanner and Sidebar TEST MODE UI', () => {
  it('renders a prominent permanent TEST MODE banner when enabled', () => {
    render(
      <TestModeBanner
        testMode={{
          enabled: true,
          label: 'TEST MODE',
          rootDir: 'D:\\workspace\\pv-test-env'
        }}
      />
    )
    const banner = screen.getByTestId('test-mode-banner')
    expect(banner).toBeInTheDocument()
    expect(banner).toHaveTextContent(/TEST MODE/i)
    expect(banner).toHaveTextContent(/D:\\workspace\\pv-test-env/i)
    expect(banner).toHaveTextContent(/production.*disabled/i)
  })

  it('renders nothing when testMode is absent or disabled', () => {
    const { container: c1 } = render(<TestModeBanner testMode={undefined} />)
    expect(c1.firstChild).toBeNull()

    const { container: c2 } = render(
      <TestModeBanner
        testMode={{
          enabled: false,
          label: 'TEST MODE',
          rootDir: 'D:\\workspace\\pv-test-env'
        }}
      />
    )
    expect(c2.firstChild).toBeNull()
  })

  it('hides Check for updates button in Sidebar when isTestMode is true', () => {
    const updateState = {
      phase: 'idle' as const,
      configured: true,
      currentVersion: '0.1.2',
      availableVersion: null,
      releaseDate: null,
      downloadProgress: null,
      activeJobs: { vaultImportActive: false, backupActive: false },
      errorMessage: null,
      failedStage: null,
      lastCheckedAtMs: null
    }

    const { rerender } = render(
      <Sidebar
        currentTab="all"
        onSelectTab={vi.fn()}
        appVersion="0.1.2"
        isTestMode={true}
        updateState={updateState}
        onCheckForUpdates={vi.fn()}
      />
    )
    expect(screen.queryByTestId('sidebar-update-btn')).toBeNull()

    rerender(
      <Sidebar
        currentTab="all"
        onSelectTab={vi.fn()}
        appVersion="0.1.2"
        isTestMode={false}
        updateState={updateState}
        onCheckForUpdates={vi.fn()}
      />
    )
    expect(screen.getByTestId('sidebar-update-btn')).toBeInTheDocument()
  })
})
