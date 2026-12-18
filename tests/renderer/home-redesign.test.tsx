import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { HomeRecentMediaGrid } from '../../src/renderer/src/components/home/HomeRecentMediaGrid'
import { HomePeopleRow } from '../../src/renderer/src/components/home/HomePeopleRow'
import { HomeSearchBar } from '../../src/renderer/src/components/home/HomeSearchBar'
import type { PhotoItem } from '../../src/shared/validation/ipc-schemas'

function makeItem(id: number, name: string, mediaKind: 'photo' | 'video' = 'photo'): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:\\sample\\${name}`,
    fileName: name,
    extension: mediaKind === 'video' ? '.mp4' : '.jpg',
    category: 'photo',
    mediaKind,
    videoContainer: mediaKind === 'video' ? 'mp4' : null,
    videoCodec: null,
    audioCodec: null,
    videoDurationMs: mediaKind === 'video' ? 5000 : null,
    videoWidthPx: null,
    videoHeightPx: null,
    videoStructureError: null,
    discoveryObservationId: id,
    byteSize: 1024,
    filesystemBirthtimeMs: null,
    filesystemMtimeMs: null,
    inferredCaptureTimeMs: null,
    firstDiscoveredAtMs: 1000,
    lastSeenAtMs: 1000,
    activeHash: null,
    activeHashVerifiedAtMs: null,
    rating: null,
    flag: 'none',
    isFavorite: false,
    annotationVersion: 0
  }
}

describe('Redesigned Home components', () => {
  it('renders one unified Your photos grid with no duplicate Recently added section or unknown capture date label', () => {
    const items = [
      makeItem(1, 'dog.jpg'),
      makeItem(2, 'beach.jpg'),
      makeItem(3, 'clip.mp4', 'video')
    ]
    render(
      <HomeRecentMediaGrid
        recentMedia={{
          items,
          mediaSort: 'recently_added',
          hasReliableDates: true,
          datedItems: [items[0]!],
          recentlyAddedItems: items,
          totalMediaCount: 3,
          unknownCaptureDateCount: 2
        }}
        mediaSort="recently_added"
        onChangeSort={vi.fn()}
        onOpenPhotoViewer={vi.fn()}
        onSeeAllPhotos={vi.fn()}
      />
    )

    expect(screen.getByRole('heading', { name: 'Your photos & videos' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Recently added' })).not.toBeInTheDocument()
    expect(screen.queryByText(/unknown capture date/i)).not.toBeInTheDocument()
    expect(screen.getByTestId('video-thumbnail-3')).toBeInTheDocument()
  })

  it('omits the People & Pets section when recognition was skipped or disabled', () => {
    const { container } = render(
      <HomePeopleRow
        peopleRow={{
          namedIdentities: [],
          totalNamedCount: 0,
          unnamedGroupCount: 0,
          needsReviewCount: 0,
          recognitionEnabled: false,
          recognitionModelReady: false
        }}
        onSelectIdentity={vi.fn()}
        onSeeAllPeople={vi.fn()}
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it('shows friendly Recognize anyone invitation when recognition is enabled and no one is named yet', () => {
    render(
      <HomePeopleRow
        peopleRow={{
          namedIdentities: [],
          totalNamedCount: 0,
          unnamedGroupCount: 2,
          needsReviewCount: 0,
          recognitionEnabled: true,
          recognitionModelReady: true
        }}
        onSelectIdentity={vi.fn()}
        onSeeAllPeople={vi.fn()}
      />
    )
    expect(screen.getByText('Recognize anyone?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add names' })).toBeInTheDocument()
  })

  it('shows one prominent Search your library input without a competing Browse all files button', () => {
    render(
      <HomeSearchBar
        searchQuery=""
        placeholder="Search your library"
        hintText="Try a name, a place or a description."
        onSearchChange={vi.fn()}
        onSearchSubmit={vi.fn()}
        onClearSearch={vi.fn()}
        onSelectIdentity={vi.fn()}
        onPickPhotoFromComputer={vi.fn()}
        onOpenLibraryPhotoPicker={vi.fn()}
      />
    )
    expect(screen.getByPlaceholderText('Search your library')).toBeInTheDocument()
    expect(screen.getByText('Try a name, a place or a description.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Browse all files/i })).not.toBeInTheDocument()
  })
})
