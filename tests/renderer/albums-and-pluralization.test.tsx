import { describe, expect, it } from 'vitest'
import { PRIMARY_VIEWS, SECONDARY_VIEWS, BOTTOM_VIEWS } from '../../src/renderer/src/views'
import { STARTUP_PAGE_OPTIONS } from '../../src/renderer/src/hooks/useAppPreferences'
import { formatCount } from '../../src/renderer/src/utils/feature-status'

describe('navigation hierarchy and Albums terminology', () => {
  it('organizes sidebar into Primary, Secondary (Favorites, Albums), and Bottom (Settings)', () => {
    expect(PRIMARY_VIEWS.map((v) => v.label)).toEqual([
      'Home',
      'Photos',
      'People & Pets',
      'Documents'
    ])
    expect(SECONDARY_VIEWS.map((v) => v.label)).toEqual(['Favorites', 'Albums'])
    expect(BOTTOM_VIEWS.map((v) => v.label)).toEqual(['Settings'])
  })

  it('uses Albums instead of Collections in startup page preferences', () => {
    expect(STARTUP_PAGE_OPTIONS.some((o) => o.label === 'Albums')).toBe(true)
    expect(STARTUP_PAGE_OPTIONS.some((o) => o.label === 'Collections')).toBe(false)
  })

  it('formats singular video count cleanly', () => {
    expect(formatCount(1, 'video')).toBe('1 video')
    expect(formatCount(2, 'video')).toBe('2 videos')
  })
})
