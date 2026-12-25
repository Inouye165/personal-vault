// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VideoSearchSection } from '../../src/renderer/src/components/VideoSearchSection'

describe('VideoSearchSection live refresh on media library updates', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    Reflect.deleteProperty(window, 'api')
  })

  it('refreshes coverage and re-runs the active video search when onMediaLibraryUpdated fires', async () => {
    vi.useFakeTimers()
    let libraryListener: (() => void) | null = null
    let indexed = false

    const getVideoVisualCoverage = vi.fn(async () => ({
      totalVideos: 1,
      indexedVideos: indexed ? 1 : 0,
      pendingVideos: indexed ? 0 : 1,
      totalKeyframes: indexed ? 2 : 0,
      pendingIdentityVideos: 0,
      failedIdentityVideos: 0,
      pendingHumanVideos: 0,
      pendingPetVideos: 0
    }))

    const searchVideos = vi.fn(async () => ({
      parsed: {
        rawQuery: 'buffalo',
        visualText: 'buffalo',
        needsAttention: false,
        minDurationMs: null,
        maxDurationMs: null,
        year: null,
        identityNames: [],
        requireAllIdentities: false,
        unmatchedPersonClause: false
      },
      modelReady: true,
      matches: indexed
        ? [
            {
              fileLocationId: 1,
              originalFilename: 'clip_scenes_01.mp4',
              originalPath: 'D:/media/clip_scenes_01.mp4',
              durationMs: 6000,
              bestTimestampMs: 3500,
              matchReason: 'Matched scene around 0:03',
              score: 0.297
            }
          ]
        : []
    }))

    const unsubscribe = vi.fn()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getVideoVisualCoverage,
      searchVideos,
      onMediaLibraryUpdated: vi.fn((cb: () => void) => {
        libraryListener = cb
        return unsubscribe
      })
    }

    const { unmount } = render(<VideoSearchSection query="buffalo" onPlayVideoAt={vi.fn()} />)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    expect(getVideoVisualCoverage).toHaveBeenCalledTimes(1)
    expect(searchVideos).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('video-search-matches-list')).not.toBeInTheDocument()

    // Background AutoVideoIndexScheduler finishes indexing and emits MEDIA_LIBRARY_UPDATED_EVENT
    indexed = true
    await act(async () => {
      libraryListener?.()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    expect(getVideoVisualCoverage).toHaveBeenCalledTimes(2)
    expect(searchVideos).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('video-search-matches-list')).toBeInTheDocument()
    expect(screen.getByText('clip_scenes_01.mp4')).toBeInTheDocument()

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
