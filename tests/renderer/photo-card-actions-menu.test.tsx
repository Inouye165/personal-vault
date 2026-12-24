// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhotoCardActionsMenu } from '../../src/renderer/src/components/PhotoCardActionsMenu'
import { SearchByPhotoButton } from '../../src/renderer/src/components/SearchByPhotoButton'

describe('PhotoCardActionsMenu viewport-aware portal popover', () => {
  const originalInnerWidth = window.innerWidth
  const originalInnerHeight = window.innerHeight

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: originalInnerHeight, configurable: true })
    vi.restoreAllMocks()
  })

  it('renders menu in document.body outside overflow:hidden card ancestors with fixed positioning', async () => {
    render(
      <div data-testid="clipped-card" style={{ overflow: 'hidden', width: 200, height: 120 }}>
        <PhotoCardActionsMenu
          fileName="beach.jpg"
          isVideo={false}
          isDetailsSelected={false}
          onFindSimilar={vi.fn()}
          onOpenDetails={vi.fn()}
          detailsTestId="details-1"
          menuTestId="menu-1"
          findSimilarTestId="similar-1"
        />
      </div>
    )

    const card = screen.getByTestId('clipped-card')
    const trigger = screen.getByTestId('menu-1')

    await act(async () => {
      fireEvent.click(trigger)
    })

    const menu = screen.getByRole('menu', { name: /Actions for beach\.jpg/i })
    expect(menu).toBeVisible()
    // Must escape the overflow:hidden card ancestor via portal
    expect(card.contains(menu)).toBe(false)
    expect(document.body.contains(menu)).toBe(true)
    expect(menu.style.position).toBe('fixed')
  })

  it('flips menu above the trigger when near the bottom of the viewport and clamps horizontally', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true })

    render(
      <PhotoCardActionsMenu
        fileName="sunset.jpg"
        isVideo={false}
        isDetailsSelected={false}
        onFindSimilar={vi.fn()}
        onOpenDetails={vi.fn()}
        detailsTestId="details-2"
        menuTestId="menu-2"
        findSimilarTestId="similar-2"
      />
    )

    const trigger = screen.getByTestId('menu-2')
    // Simulate trigger near bottom-left edge of viewport
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 560,
      bottom: 586,
      left: 4,
      right: 32,
      width: 28,
      height: 26,
      x: 4,
      y: 560,
      toJSON: () => ({})
    })
    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.getAttribute('role') === 'menu') {
        return {
          top: 0,
          bottom: 84,
          left: 0,
          right: 210,
          width: 210,
          height: 84,
          x: 0,
          y: 0,
          toJSON: () => ({})
        }
      }
      return origGetRect.call(this)
    })

    await act(async () => {
      fireEvent.click(trigger)
    })

    const menu = screen.getByRole('menu', { name: /Actions for sunset\.jpg/i })
    const top = Number.parseFloat(menu.style.top)
    const left = Number.parseFloat(menu.style.left)
    // Placed above trigger: 560 - 4 - 84 = 472
    expect(top + 84).toBeLessThanOrEqual(560)
    // Clamped inside left viewport margin (>= 8px)
    expect(left).toBeGreaterThanOrEqual(8)
    expect(left + 210).toBeLessThanOrEqual(800 - 8)
  })

  it('supports keyboard navigation, Escape focus restoration, and click-outside dismissal', async () => {
    const onFindSimilar = vi.fn()
    const onOpenDetails = vi.fn()

    render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <PhotoCardActionsMenu
          fileName="dog.jpg"
          isVideo={false}
          isDetailsSelected={false}
          onFindSimilar={onFindSimilar}
          onOpenDetails={onOpenDetails}
          detailsTestId="details-3"
          menuTestId="menu-3"
          findSimilarTestId="similar-3"
        />
      </div>
    )

    const trigger = screen.getByTestId('menu-3')
    await act(async () => {
      fireEvent.click(trigger)
    })

    const menu = screen.getByRole('menu', { name: /Actions for dog\.jpg/i })
    const items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(2)
    expect(document.activeElement).toBe(items[0])

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])

    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(items[0])

    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(items[1])

    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Reopen and dismiss via outside click
    await act(async () => {
      fireEvent.click(trigger)
    })
    expect(screen.getByRole('menu')).toBeVisible()
    fireEvent.mouseDown(screen.getByTestId('outside-btn'))
    expect(screen.queryByRole('menu')).toBeNull()

    // Reopen and click menu item (must not dismiss before click runs)
    await act(async () => {
      fireEvent.click(trigger)
    })
    const similarBtn = screen.getByTestId('similar-3')
    fireEvent.mouseDown(similarBtn)
    fireEvent.click(similarBtn)
    expect(onFindSimilar).toHaveBeenCalledTimes(1)
  })

  it('closes menu when the trigger scrolls outside the viewport', async () => {
    render(
      <PhotoCardActionsMenu
        fileName="scroll.jpg"
        isVideo={false}
        isDetailsSelected={false}
        onFindSimilar={vi.fn()}
        onOpenDetails={vi.fn()}
        detailsTestId="details-4"
        menuTestId="menu-4"
        findSimilarTestId="similar-4"
      />
    )

    const trigger = screen.getByTestId('menu-4')
    await act(async () => {
      fireEvent.click(trigger)
    })
    expect(screen.getByRole('menu')).toBeVisible()

    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: -100,
      bottom: -74,
      left: 100,
      right: 128,
      width: 28,
      height: 26,
      x: 100,
      y: -100,
      toJSON: () => ({})
    })

    await act(async () => {
      window.dispatchEvent(new Event('scroll'))
    })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('renders SearchByPhotoButton menu in a portal with viewport clamping', async () => {
    render(
      <div data-testid="clipped-search" style={{ overflow: 'hidden' }}>
        <SearchByPhotoButton onPickFromComputer={vi.fn()} onPickFromLibrary={vi.fn()} />
      </div>
    )
    const wrapper = screen.getByTestId('clipped-search')
    fireEvent.click(screen.getByTestId('search-with-photo-btn'))
    const menu = screen.getByTestId('search-with-photo-menu')
    expect(wrapper.contains(menu)).toBe(false)
    expect(menu.style.position).toBe('fixed')
  })
})
