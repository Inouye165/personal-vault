import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Header } from '../../src/renderer/src/components/Header'
import type { BridgeState } from '../../src/renderer/src/hooks/useVaultApi'

const readyState: BridgeState = {
  phase: 'ready',
  appInfo: {
    name: 'Personal Vault',
    version: '0.1.0',
    platform: 'win32',
    isPackaged: false
  },
  vaultStatus: {
    sourceCount: 1,
    itemCount: 5,
    isReady: true
  }
}

describe('Header global search visibility on non-search tabs', () => {
  it.each(['backup', 'settings'] as const)(
    'hides the global search input on the %s tab so stale queries do not bleed in',
    (tab) => {
      render(
        <Header
          searchQuery="buffalo"
          onSearchChange={vi.fn()}
          onSearchSubmit={vi.fn()}
          onClearSearch={vi.fn()}
          hasActiveUnifiedSearch={true}
          state={readyState}
          currentTab={tab}
          isDuplicateReviewOpen={false}
          onBrowseAllFiles={vi.fn()}
          isNavOpen={false}
          onToggleNav={vi.fn()}
          theme="light"
          onSelectTheme={vi.fn()}
        />
      )
      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
      expect(screen.queryByDisplayValue('buffalo')).not.toBeInTheDocument()
    }
  )

  it('keeps the search box visible on All Files when browsing', () => {
    render(
      <Header
        searchQuery=""
        onSearchChange={vi.fn()}
        onSearchSubmit={vi.fn()}
        onClearSearch={vi.fn()}
        hasActiveUnifiedSearch={false}
        state={readyState}
        currentTab="all"
        isDuplicateReviewOpen={false}
        onBrowseAllFiles={vi.fn()}
        isNavOpen={false}
        onToggleNav={vi.fn()}
        theme="light"
        onSelectTheme={vi.fn()}
      />
    )
    expect(screen.getByRole('searchbox')).toBeInTheDocument()
  })
})
