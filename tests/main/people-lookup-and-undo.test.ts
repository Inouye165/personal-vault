// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { CatalogDatabase } from '../../src/main/services/catalog/database'

describe('People & Pets Name Lookup, Home Row Ordering, and Authoritative Undo', () => {
  let rootDir: string
  let photosDir: string
  let dbPath: string
  let catalog: CatalogDatabase

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-people-lookup-undo-'))
    photosDir = join(rootDir, 'photos')
    dbPath = join(rootDir, 'catalog.db')
    mkdirSync(photosDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: dbPath })

    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) {
      const p = join(photosDir, name)
      const buf = await sharp({
        create: { width: 80, height: 80, channels: 3, background: { r: 100, g: 120, b: 140 } }
      })
        .jpeg()
        .toBuffer()
      writeFileSync(p, buf)
      const st = statSync(p)
      catalog.persistDiscoveryBatch(photosDir, [
        {
          originalPath: p,
          fileName: name,
          extension: '.jpg',
          category: 'photo',
          byteSize: buf.length,
          birthtimeMs: st.birthtimeMs,
          mtimeMs: st.mtimeMs,
          discoveredAtMs: Date.now()
        }
      ])
    }
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('deterministically looks up named identities and aliases while hiding hidden/ignored/unnamed entries', () => {
    const repo = catalog.getPeopleRepository()
    const files = catalog.queryFileLocations({ limit: 10 }).items

    const dobby1 = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      aliases: ['Dobbs']
    })
    const dobby2 = repo.createIdentity({
      kind: 'pet',
      species: 'cat',
      displayName: 'Dobby',
      aliases: ['Little Dobby']
    })
    const hiddenDobby = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Dobby Hidden'
    })
    repo.updateIdentity({ identityId: hiddenDobby.id, isHidden: true })
    const unnamed = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: null,
      isNamed: false
    })

    // Attach 2 photos to dobby1, 1 to dobby2
    repo.createManualObservation({
      fileLocationId: files[0]!.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
      identityId: dobby1.id
    })
    repo.createManualObservation({
      fileLocationId: files[1]!.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
      identityId: dobby1.id
    })
    repo.createManualObservation({
      fileLocationId: files[2]!.id,
      subjectKind: 'pet',
      species: 'cat',
      bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
      identityId: dobby2.id
    })
    expect(unnamed.isNamed).toBe(false)

    // Lookup by exact name returns both named Dobby profiles (higher photoCount first), never hidden or unnamed
    const matches = repo.lookupNamedIdentitiesByName('dobby')
    expect(matches.map((m) => m.id)).toEqual([dobby1.id, dobby2.id])

    // Lookup by alias returns matchedAlias
    const aliasMatches = repo.lookupNamedIdentitiesByName('Dobbs')
    expect(aliasMatches).toHaveLength(1)
    expect(aliasMatches[0]?.id).toBe(dobby1.id)
    expect(aliasMatches[0]?.matchedAlias).toBe('Dobbs')
  })

  it('orders Home people row stably by pinned -> lastViewed -> photoCount and excludes hidden/unnamed', () => {
    const repo = catalog.getPeopleRepository()
    const files = catalog.queryFileLocations({ limit: 10 }).items

    const alice = repo.createIdentity({ kind: 'person', species: 'human', displayName: 'Alice' })
    const bob = repo.createIdentity({ kind: 'person', species: 'human', displayName: 'Bob' })
    const carol = repo.createIdentity({ kind: 'person', species: 'human', displayName: 'Carol' })
    const hidden = repo.createIdentity({ kind: 'person', species: 'human', displayName: 'Secret' })
    repo.updateIdentity({ identityId: hidden.id, isHidden: true })
    repo.createIdentity({ kind: 'person', species: 'human', displayName: null, isNamed: false })

    // Give Carol 2 photos, Alice 1 photo, Bob 0 photos
    repo.createManualObservation({
      fileLocationId: files[0]!.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      identityId: carol.id
    })
    repo.createManualObservation({
      fileLocationId: files[1]!.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      identityId: carol.id
    })
    repo.createManualObservation({
      fileLocationId: files[2]!.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      identityId: alice.id
    })

    // Pin Bob (0 photos) -> Carol (2 photos), then Alice (1 photo), then Bob (0 photos) because populated identities come first
    repo.updateIdentity({ identityId: bob.id, isPinned: true })
    expect(repo.listHomePeopleRow(10).map((i) => i.id)).toEqual([carol.id, alice.id, bob.id])

    // Mark Alice viewed -> Alice (recently viewed, populated) moves ahead of Carol, Bob (0 photos) remains after populated
    repo.markIdentityViewed(alice.id)
    expect(repo.listHomePeopleRow(10).map((i) => i.id)).toEqual([alice.id, carol.id, bob.id])
  })

  it('reports authoritative hasUndoableAction accurately across actions, final undo, and restart', () => {
    const repo = catalog.getPeopleRepository()
    expect(repo.hasUndoableAction()).toBe(false)

    const alice = repo.createIdentity({ kind: 'person', species: 'human', displayName: 'Alice' })
    expect(repo.hasUndoableAction()).toBe(false) // createIdentity does not push undo history

    repo.updateIdentity({ identityId: alice.id, displayName: 'Alice B' })
    expect(repo.hasUndoableAction()).toBe(true)

    // Reopen catalog to prove restart persistence of undo state
    catalog.close()
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const repoAfterRestart = catalog.getPeopleRepository()
    expect(repoAfterRestart.hasUndoableAction()).toBe(true)

    const undone = repoAfterRestart.undoLastAction()
    expect(undone.undone).toBe(true)
    // Immediately false after final undoable action!
    expect(repoAfterRestart.hasUndoableAction()).toBe(false)
  })
})
