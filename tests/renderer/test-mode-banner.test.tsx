import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TestModeBanner } from '../../src/renderer/src/components/TestModeBanner'

describe('TestModeBanner', () => {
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
})
