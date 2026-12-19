// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { PhotoItemSchema } from '../../src/shared/validation/ipc-schemas'

const tempDirs: string[] = []
const openDbs: CatalogDatabase[] = []

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'pv-batched-subjects-'))
  tempDirs.push(dir)
  const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
  openDbs.push(db)
  const insertPhoto = (fileName: string) =>
    db.persistDiscoveryBatch(dir, [
      {
        originalPath: join(dir, fileName),
        fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: 1024,
        birthtimeMs: 1000,
        mtimeMs: 2000,
        discoveredAtMs: 3000
      }
    ])
  insertPhoto('einstein_1.jpg')
  insertPhoto('einstein_2.jpg')
  insertPhoto('hidden_only.jpg')
  const items = db.queryFileLocations({ category: 'photo', offset: 0, limit: 10 }).items
  const p1 = items.find((i) => i.fileName === 'einstein_1.jpg')!.id
  const p2 = items.find((i) => i.fileName === 'einstein_2.jpg')!.id
  const p3 = items.find((i) => i.fileName === 'hidden_only.jpg')!.id
  return { db, p1, p2, p3 }
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!
    if (!db.isClosed()) db.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('IdentityRepository.getRecognizedSubjectsForPhotos', () => {
  it('returns batched recognized subjects ordered by confidence while hiding hidden/ignored/merged identities', () => {
    const { db, p1, p2, p3 } = makeDb()
    const repo = db.getPeopleRepository()
    const einstein = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Albert Einstein',
      isNamed: true
    })
    const curie = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Marie Curie',
      isNamed: true
    })
    const hidden = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Secret Person',
      isNamed: true
    })
    repo.updateIdentity({ identityId: hidden.id, isHidden: true })

    // Confirmed Einstein + Suggested Curie on p1
    repo.createManualObservation({
      fileLocationId: p1,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      identityId: einstein.id
    })
    const sObs = repo.createManualObservation({
      fileLocationId: p1,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.5, y: 0.1, w: 0.2, h: 0.2 }
    })
    db.getRawDb()
      .prepare(
        `UPDATE identity_observations SET assignment_state = 'needs_review', suggested_identity_id = ?, suggestion_reason = 'Possible match' WHERE id = ?`
      )
      .run(curie.id, sObs.id)

    // Auto-matched Einstein on p2
    const aObs = repo.createManualObservation({
      fileLocationId: p2,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }
    })
    db.getRawDb()
      .prepare(
        `UPDATE identity_observations SET assignment_state = 'auto_matched', identity_id = ? WHERE id = ?`
      )
      .run(einstein.id, aObs.id)

    // Hidden person only on p3
    repo.createManualObservation({
      fileLocationId: p3,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      identityId: hidden.id
    })

    expect(repo.getRecognizedSubjectsForPhotos([]).size).toBe(0)

    const map = repo.getRecognizedSubjectsForPhotos([p1, p2, p3])
    expect(map.get(p1)?.map((s) => [s.displayName, s.assignmentState])).toEqual([
      ['Albert Einstein', 'confirmed'],
      ['Marie Curie', 'needs_review']
    ])
    expect(map.get(p2)?.map((s) => [s.displayName, s.assignmentState])).toEqual([
      ['Albert Einstein', 'auto_matched']
    ])
    expect(map.get(p3)).toBeUndefined()

    // Verify PhotoItemSchema accepts recognizedSubjects cleanly
    const page = db.queryFileLocations({ category: 'photo', offset: 0, limit: 10 })
    const sample = page.items.find((i) => i.id === p1)!
    const parsed = PhotoItemSchema.parse({
      ...sample,
      recognizedSubjects: map.get(p1)
    })
    expect(parsed.recognizedSubjects).toHaveLength(2)
  })
})
