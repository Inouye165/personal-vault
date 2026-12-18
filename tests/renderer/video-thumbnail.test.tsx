import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { VideoThumbnail } from '../../src/renderer/src/components/VideoThumbnail'

describe('VideoThumbnail', () => {
  it('renders an accessible fallback with play cue and formatted duration when video API is absent', () => {
    render(
      <VideoThumbnail
        locationId={42}
        fileName="birthday_clip.mp4"
        durationMs={12_000}
      />
    )
    expect(screen.getByTestId('video-thumbnail-42')).toBeInTheDocument()
    expect(screen.getByText('0:12')).toBeInTheDocument()
  })

  it('shows Video badge cleanly when duration is unknown', () => {
    render(<VideoThumbnail locationId={7} fileName="clip.mp4" durationMs={null} />)
    expect(screen.getByTestId('video-thumbnail-7')).toBeInTheDocument()
    expect(screen.getByText('Video')).toBeInTheDocument()
  })
})
