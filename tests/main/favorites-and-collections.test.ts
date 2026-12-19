// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { CatalogDatabase } from '../../src/main/services/catalog/database'

describe('Favorites and Collections Backend (Migration 26 + Journal)', () => {
  let rootDir: string
  let photosDir: string
  let catalog: CatalogDatabase
  let journal: AnnotationJournal

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-fav-col-'))
    photosDir = join(rootDir, 'photos')
    mkdirSync(photosDir, { recursive: true })
    journal = new AnnotationJournal({ storageDir: join(rootDir, 'annotations') })
    await journal.initialize()
    catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db'), journal })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  async function addPhoto(fileName: string, rgb: { r: number; g: number; b: number }) {
    const p = join(photosDir, fileName)
    const buf = await sharp({ create: { width: 80, height: 60, channels: 3, background: rgb } })
      .jpeg()
      .toBuffer()
    writeFileSync(p, buf)
    const st = statSync(p)
    const sha = createHash('sha256').update(buf).digest('hex')
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: p,
        fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: buf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    catalog.recordHashObservation({
      originalPath: p,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: st.mtimeMs,
      hashedAtMs: Date.now()
    })
    return { item: catalog.getFileLocationByPath(p)!, path: p, sha }
  }

  it('stores dedicated favorite state independently of ratings, picks, and rejects', async () => {
    const { item: p1 } = await addPhoto('one.jpg', { r: 200, g: 100, b: 50 })
    const { item: p2 } = await addPhoto('two.jpg', { r: 50, g: 100, b: 200 })

    // Rating 5 or pick flag must NOT mark a photo as favorite
    catalog.setPhotoAnnotation({
      fileLocationId: p1.id,
      expectedRevision: catalog.getPhotoRevisionString(p1.id),
      expectedVersion: 0,
      rating: 5,
      flag: 'pick'
    })
    // Reject flag on p2
    catalog.setPhotoAnnotation({
      fileLocationId: p2.id,
      expectedRevision: catalog.getPhotoRevisionString(p2.id),
      expectedVersion: 0,
      rating: 1,
      flag: 'reject'
    })

    expect(catalog.getFileLocationById(p1.id)?.isFavorite).toBe(false)
    expect(catalog.getFileLocationById(p2.id)?.isFavorite).toBe(false)
    expect(catalog.queryFileLocations({ category: 'photo', onlyFavorites: true }).totalCount).toBe(
      0
    )

    // Favorite p2 even though it has rating=1 and flag='reject'; annotations must remain intact
    const favRes = catalog.setPhotoFavorite({
      fileLocationId: p2.id,
      isFavorite: true
    })
    expect(favRes.isFavorite).toBe(true)

    const p2After = catalog.getFileLocationById(p2.id)!
    expect(p2After.isFavorite).toBe(true)
    expect(p2After.rating).toBe(1)
    expect(p2After.flag).toBe('reject')

    // Favorite p1 slightly later and query ordered by favorited_desc
    await new Promise((r) => setTimeout(r, 10))
    catalog.setPhotoFavorite({ fileLocationId: p1.id, isFavorite: true })

    const favPage = catalog.queryFileLocations({
      category: 'photo',
      onlyFavorites: true,
      orderBy: 'favorited_desc'
    })
    expect(favPage.totalCount).toBe(2)
    expect(favPage.items.map((i) => i.id)).toEqual([p1.id, p2.id])

    // Unfavorite p1 -> p1 stays rated 5 / pick
    catalog.setPhotoFavorite({ fileLocationId: p1.id, isFavorite: false })
    const p1After = catalog.getFileLocationById(p1.id)!
    expect(p1After.isFavorite).toBe(false)
    expect(p1After.rating).toBe(5)
    expect(p1After.flag).toBe('pick')

    // Verify journal recorded photo_favorite entries
    const entries = [...journal.iterateEntriesSync()]
    expect(entries.some((e) => e.kind === 'photo_favorite' && e.isFavorite === true)).toBe(true)
    expect(entries.some((e) => e.kind === 'photo_favorite' && e.isFavorite === false)).toBe(true)
  })

  it('deletes a collection without deleting cataloged photos or original files and exposes coverPhotoId', async () => {
    const { item: p1, path: path1, sha: sha1 } = await addPhoto('c1.jpg', { r: 10, g: 20, b: 30 })
    const { item: p2 } = await addPhoto('c2.jpg', { r: 30, g: 20, b: 10 })

    const col = catalog.createCollection({ name: 'Family Trips' })
    catalog.addCollectionMember({
      collectionId: col.id,
      fileLocationId: p1.id,
      expectedRevision: catalog.getPhotoRevisionString(p1.id)
    })
    catalog.addCollectionMember({
      collectionId: col.id,
      fileLocationId: p2.id,
      expectedRevision: catalog.getPhotoRevisionString(p2.id)
    })

    const listed = catalog.listCollections()
    expect(listed.items[0]?.photoCount).toBe(2)
    expect(listed.items[0]?.coverPhotoId).toBe(p1.id)

    const delRes = catalog.deleteCollection({ collectionId: col.id })
    expect(delRes.success).toBe(true)
    expect(catalog.listCollections().totalCount).toBe(0)
    expect(catalog.getCollectionMembershipsForPhoto({ fileLocationId: p1.id }).totalCount).toBe(0)

    // Catalog records and original files remain intact
    expect(catalog.getFileLocationById(p1.id)).not.toBeNull()
    expect(catalog.getFileLocationById(p2.id)).not.toBeNull()
    const diskSha = createHash('sha256').update(readFileSync(path1)).digest('hex')
    expect(diskSha).toBe(sha1)

    const entries = [...journal.iterateEntriesSync()]
    expect(entries.some((e) => e.kind === 'collection_deleted' && e.collectionId === col.id)).toBe(
      true
    )
  })
})
