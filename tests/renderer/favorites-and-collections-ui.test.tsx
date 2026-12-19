// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CollectionItem, PhotoItem } from '../../src/shared/validation/ipc-schemas'
import { FavoritesPanel } from '../../src/renderer/src/components/FavoritesPanel'
import { CollectionsPanel } from '../../src/renderer/src/components/CollectionsPanel'

const SAMPLE_PHOTO: PhotoItem = {
  id: 301,
  sourceId: 1,
  originalPath: 'D:\\photos\\lake.jpg',
  fileName: 'lake.jpg',
  extension: '.jpg',
  category: 'photo',
  mediaKind: 'photo',
  discoveryObservationId: 10,
  byteSize: 2048,
  filesystemBirthtimeMs: 1700000000000,
  filesystemMtimeMs: 1700000000000,
  inferredCaptureTimeMs: 1700000000000,
  firstDiscoveredAtMs: 1700000000000,
  lastSeenAtMs: 1700000000000,
  activeHash: 'd'.repeat(64),
  activeHashVerifiedAtMs: 1700000000000,
  rating: null,
  flag: 'none',
  isFavorite: true,
  annotationVersion: 0
}

const SAMPLE_COLLECTION: CollectionItem = {
  id: 7,
  name: 'Summer Vacation',
  normalizedName: 'summer vacation',
  createdAtMs: 1000,
  updatedAtMs: 1000,
  photoCount: 1,
  coverPhotoId: 301
}

describe('FavoritesPanel and CollectionsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      getPhotosPage: vi.fn().mockResolvedValue({
        items: [SAMPLE_PHOTO],
        totalCount: 1,
        offset: 0,
        limit: 50,
        hasMore: false
      }),
      getThumbnail: vi.fn().mockResolvedValue({ status: 'pending', locationId: 301 }),
      setPhotoFavorite: vi.fn().mockResolvedValue({
        success: true,
        fileLocationId: 301,
        isFavorite: false,
        favoritedAtMs: null
      }),
      listCollections: vi.fn().mockResolvedValue({
        items: [SAMPLE_COLLECTION],
        totalCount: 1,
        offset: 0,
        limit: 50,
        hasMore: false
      }),
      createCollection: vi.fn().mockResolvedValue({
        collection: {
          id: 8,
          name: 'Dog Photos',
          normalizedName: 'dog photos',
          createdAtMs: 2000,
          updatedAtMs: 2000,
          photoCount: 0,
          coverPhotoId: null
        }
      }),
      renameCollection: vi.fn().mockResolvedValue({
        collection: {
          ...SAMPLE_COLLECTION,
          name: 'Mountain Trips',
          normalizedName: 'mountain trips'
        }
      }),
      deleteCollection: vi.fn().mockResolvedValue({
        success: true,
        collectionId: 7
      }),
      addCollectionMember: vi.fn().mockResolvedValue({ success: true, isNew: true }),
      removeCollectionMember: vi.fn().mockResolvedValue({ success: true }),
      getOriginalPhoto: vi.fn().mockResolvedValue({ status: 'unavailable', locationId: 301 })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('loads and displays favorites, removes favorite via Heart toggle, and renders empty state when none', async () => {
    const onFavoriteUpdated = vi.fn()
    render(<FavoritesPanel onNavigatePhotos={vi.fn()} onFavoriteUpdated={onFavoriteUpdated} />)

    await waitFor(() => {
      expect(screen.getByTestId('favorites-panel')).toBeTruthy()
    })
    expect(window.api.getPhotosPage).toHaveBeenCalledWith(
      expect.objectContaining({ onlyFavorites: true, orderBy: 'favorited_desc' })
    )
    expect(screen.getByText('lake.jpg')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('favorite-toggle-301'))
    })
    expect(window.api.setPhotoFavorite).toHaveBeenCalledWith({
      fileLocationId: 301,
      isFavorite: false
    })
    expect(onFavoriteUpdated).toHaveBeenCalled()
    expect(screen.getByTestId('favorites-empty-state')).toBeTruthy()
  })

  it('creates, opens, renames, removes members, and safely deletes a collection without deleting photos', async () => {
    render(<CollectionsPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('collections-panel')).toBeTruthy()
    })
    expect(await screen.findByText('Summer Vacation')).toBeTruthy()

    // Create collection
    fireEvent.click(screen.getByTestId('collections-create-toggle-btn'))
    fireEvent.change(screen.getByTestId('collections-create-name-input'), {
      target: { value: 'Dog Photos' }
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('collections-create-submit-btn'))
    })
    expect(window.api.createCollection).toHaveBeenCalledWith({ name: 'Dog Photos' })

    // Open Summer Vacation
    await act(async () => {
      fireEvent.click(screen.getByTestId('collection-card-open-7'))
    })
    expect(window.api.getPhotosPage).toHaveBeenCalledWith(
      expect.objectContaining({ collectionId: 7 })
    )
    expect(screen.getByText('lake.jpg')).toBeTruthy()

    // Rename collection
    fireEvent.click(screen.getByTestId('collection-rename-toggle-btn'))
    fireEvent.change(screen.getByTestId('collection-rename-input'), {
      target: { value: 'Mountain Trips' }
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('collection-rename-save-btn'))
    })
    expect(window.api.renameCollection).toHaveBeenCalledWith({
      collectionId: 7,
      name: 'Mountain Trips'
    })

    // Remove photo from collection
    await act(async () => {
      fireEvent.click(screen.getByTestId('collection-remove-member-301'))
    })
    expect(window.api.removeCollectionMember).toHaveBeenCalledWith(
      expect.objectContaining({ collectionId: 7, fileLocationId: 301 })
    )

    // Delete collection requires explicit confirmation
    fireEvent.click(screen.getByTestId('collection-delete-btn'))
    expect(screen.getByTestId('collection-delete-confirm-btn')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId('collection-delete-confirm-btn'))
    })
    expect(window.api.deleteCollection).toHaveBeenCalledWith({ collectionId: 7 })
  })
})
