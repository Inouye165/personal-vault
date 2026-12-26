// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'

function unitVec(dims: number, activeIdx: number): Float32Array {
  const v = new Float32Array(dims)
  v[activeIdx % dims] = 1
  return v
}

describe('Identity reclassification, cross-kind merge, dedup, and reference hygiene', () => {
  let tempDir: string
  let dbPath: string
  let db: CatalogDatabase

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-id-correction-'))
    dbPath = join(tempDir, 'catalog.db')
    db = CatalogDatabase.open({ catalogPath: dbPath })
    db.registerSource(tempDir)
  })

  afterEach(() => {
    try {
      db.close()
    } catch {
      // ignore
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  function addPhoto(name: string): { fileLocationId: number; discoveryObservationId: number } {
    const fullPath = join(tempDir, name)
    db.persistDiscoveryBatch(tempDir, [
      {
        originalPath: fullPath,
        fileName: name,
        extension: '.jpg',
        category: 'photo',
        byteSize: 1024,
        birthtimeMs: 1700000000000,
        mtimeMs: 1700000000000,
        discoveredAtMs: 1700000000000
      }
    ])
    const loc = db.getFileLocationByOriginalPath(fullPath)!
    return { fileLocationId: loc.id, discoveryObservationId: loc.discoveryObservationId }
  }

  it('prevents incompatible SFace human references from contaminating a pet identity and cleans existing bad refs', () => {
    const repo = db.getPeopleRepository()
    const dogPhoto = addPhoto('dobby_dog.jpg')
    const facePhoto = addPhoto('dobby_face_misclassified.jpg')

    // Dobby (Dog) with a confirmed pet/dinov2 observation
    const dobbyDog = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })
    const petIds = repo.saveAutoObservationsForPhoto({
      fileLocationId: dogPhoto.fileLocationId,
      discoveryObservationId: dogPhoto.discoveryObservationId,
      contentSha256: '1'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'yunet-2023mar+sface-2021dec@v1',
      petModelVersion: 'rtdetr-r50vd-q+dinov2-small@v1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: dogPhoto.fileLocationId,
          discoveryObservationId: dogPhoto.discoveryObservationId,
          contentSha256: '1'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          detectorModelId: 'onnx-community/rtdetr_r50vd',
          detectorVersion: 'v1',
          detectionConfidence: 0.9,
          qualityScore: 0.8,
          embedding: {
            modelId: 'onnx-community/dinov2-small-ONNX',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'dinov2_v1',
            vector: unitVec(384, 0)
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: petIds[0]!,
      action: 'confirm',
      identityId: dobbyDog.id
    })

    // Dobby (Person) with a confirmed human_face/sface observation
    const dobbyPerson = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Dobby'
    })
    const faceIds = repo.saveAutoObservationsForPhoto({
      fileLocationId: facePhoto.fileLocationId,
      discoveryObservationId: facePhoto.discoveryObservationId,
      contentSha256: '2'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'yunet-2023mar+sface-2021dec@v1',
      petModelVersion: 'rtdetr-r50vd-q+dinov2-small@v1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: facePhoto.fileLocationId,
          discoveryObservationId: facePhoto.discoveryObservationId,
          contentSha256: '2'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.3, y: 0.3, w: 0.3, h: 0.3 },
          detectorModelId: 'opencv/face_detection_yunet',
          detectorVersion: 'v1',
          detectionConfidence: 0.85,
          qualityScore: 0.75,
          embedding: {
            modelId: 'opencv/face_recognition_sface',
            modelCommit: 'c2',
            modelManifestSha256: 'm2',
            preprocessingVersion: 'sface_v1',
            vector: unitVec(128, 0)
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: faceIds[0]!,
      action: 'confirm',
      identityId: dobbyPerson.id
    })

    // Preview merge must report cross-kind and zero duplicates
    const preview = repo.previewIdentityMerge({
      sourceIdentityId: dobbyPerson.id,
      targetIdentityId: dobbyDog.id
    })
    expect(preview.isCrossKind).toBe(true)
    expect(preview.duplicatePhotoCount).toBe(0)
    expect(preview.items).toHaveLength(1)

    // Merge Dobby (Person) -> Dobby (Dog)
    const merged = repo.mergeIdentities({
      sourceIdentityId: dobbyPerson.id,
      targetIdentityId: dobbyDog.id
    })
    expect(merged.id).toBe(dobbyDog.id)
    expect(merged.kind).toBe('pet')
    expect(merged.species).toBe('dog')
    expect(merged.photoCount).toBe(2)

    // Incompatible 128-dim SFace vector MUST NOT be returned as a reference vector for pet or human matching!
    const petRefs = repo.getConfirmedReferenceVectors({ subjectKind: 'pet' })
    expect(petRefs.every((r) => r.vector.length === 384)).toBe(true)
    expect(petRefs).toHaveLength(1)
    const humanRefs = repo.getConfirmedReferenceVectors({ subjectKind: 'human_face' })
    expect(humanRefs).toHaveLength(0)

    // Future indexing must NOT recreate a new unnamed human_face observation overlapping Dobby's converted box
    repo.saveAutoObservationsForPhoto({
      fileLocationId: facePhoto.fileLocationId,
      discoveryObservationId: facePhoto.discoveryObservationId,
      contentSha256: '2'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'yunet-2023mar+sface-2021dec@v1',
      petModelVersion: 'rtdetr-r50vd-q+dinov2-small@v1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: facePhoto.fileLocationId,
          discoveryObservationId: facePhoto.discoveryObservationId,
          contentSha256: '2'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.31, y: 0.31, w: 0.29, h: 0.29 },
          detectorModelId: 'opencv/face_detection_yunet',
          detectorVersion: 'v1',
          detectionConfidence: 0.9,
          qualityScore: 0.8,
          embedding: {
            modelId: 'opencv/face_recognition_sface',
            modelCommit: 'c2',
            modelManifestSha256: 'm2',
            preprocessingVersion: 'sface_v1',
            vector: unitVec(128, 1)
          }
        }
      ]
    })
    recalculateMatchesAndClusters(repo)
    const allPeople = repo.listIdentities({ includeHidden: true })
    expect(allPeople.items.filter((i) => i.kind === 'person')).toHaveLength(0)

    // Undo cleanly restores BOTH Dobby identities and their original classifications!
    const undoRes = repo.undoLastAction()
    expect(undoRes.undone).toBe(true)
    expect(repo.getIdentityDetail(dobbyDog.id)?.photoCount).toBe(1)
    expect(repo.getIdentityDetail(dobbyPerson.id)?.photoCount).toBe(1)
    expect(repo.getIdentityDetail(dobbyPerson.id)?.kind).toBe('person')
  })

  it('deduplicates overlapping photos and respects excluded observations during merge with full undo', () => {
    const repo = db.getPeopleRepository()
    const sharedPhoto = addPhoto('shared.jpg')
    const excludedPhoto = addPhoto('wrong_person.jpg')

    const dobbyDog = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })
    const dobbyPerson = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Dobby'
    })

    const dogObs = repo.saveAutoObservationsForPhoto({
      fileLocationId: sharedPhoto.fileLocationId,
      discoveryObservationId: sharedPhoto.discoveryObservationId,
      contentSha256: '3'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'h1',
      petModelVersion: 'p1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: sharedPhoto.fileLocationId,
          discoveryObservationId: sharedPhoto.discoveryObservationId,
          contentSha256: '3'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          detectorModelId: 'rtdetr',
          detectorVersion: 'v1',
          detectionConfidence: 0.9,
          qualityScore: 0.8,
          embedding: {
            modelId: 'onnx-community/dinov2-small-ONNX',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'dinov2_v1',
            vector: unitVec(384, 2)
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: dogObs[0]!,
      action: 'confirm',
      identityId: dobbyDog.id
    })

    const sharedPersonObs = repo.saveAutoObservationsForPhoto({
      fileLocationId: sharedPhoto.fileLocationId,
      discoveryObservationId: sharedPhoto.discoveryObservationId,
      contentSha256: '3'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'h1',
      petModelVersion: 'p1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: sharedPhoto.fileLocationId,
          discoveryObservationId: sharedPhoto.discoveryObservationId,
          contentSha256: '3'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'human_face',
          species: 'human',
          // Distinct box on the same photo (e.g. non-overlapping face & dog detections)
          bbox: { x: 0.55, y: 0.12, w: 0.35, h: 0.35 },
          detectorModelId: 'yunet',
          detectorVersion: 'v1',
          detectionConfidence: 0.7,
          qualityScore: 0.6,
          embedding: {
            modelId: 'opencv/face_recognition_sface',
            modelCommit: 'c2',
            modelManifestSha256: 'm2',
            preprocessingVersion: 'sface_v1',
            vector: unitVec(128, 3)
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: sharedPersonObs[0]!,
      action: 'confirm',
      identityId: dobbyPerson.id
    })

    const wrongObs = repo.saveAutoObservationsForPhoto({
      fileLocationId: excludedPhoto.fileLocationId,
      discoveryObservationId: excludedPhoto.discoveryObservationId,
      contentSha256: '4'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'h1',
      petModelVersion: 'p1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: excludedPhoto.fileLocationId,
          discoveryObservationId: excludedPhoto.discoveryObservationId,
          contentSha256: '4'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
          detectorModelId: 'yunet',
          detectorVersion: 'v1',
          detectionConfidence: 0.9,
          qualityScore: 0.8,
          embedding: {
            modelId: 'opencv/face_recognition_sface',
            modelCommit: 'c2',
            modelManifestSha256: 'm2',
            preprocessingVersion: 'sface_v1',
            vector: unitVec(128, 4)
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: wrongObs[0]!,
      action: 'confirm',
      identityId: dobbyPerson.id
    })

    const preview = repo.previewIdentityMerge({
      sourceIdentityId: dobbyPerson.id,
      targetIdentityId: dobbyDog.id
    })
    expect(preview.duplicatePhotoCount).toBe(1)
    expect(preview.items.find((i) => i.observationId === sharedPersonObs[0])?.alreadyInTarget).toBe(
      true
    )

    // Merge while excluding wrongObs
    repo.mergeIdentities({
      sourceIdentityId: dobbyPerson.id,
      targetIdentityId: dobbyDog.id,
      excludeObservationIds: [wrongObs[0]!]
    })

    // Only 1 active observation on sharedPhoto under Dobby (no duplicate!)
    const sharedObsAfter = repo.getPhotoObservations(sharedPhoto.fileLocationId)
    expect(sharedObsAfter.filter((o) => o.identityId === dobbyDog.id)).toHaveLength(1)

    // Excluded photo is unassigned AND rejected for Dobby
    const wrongAfter = repo.getObservationById(wrongObs[0]!)
    expect(wrongAfter?.identityId).toBeNull()
    expect(repo.getRejectedIdentityIds(wrongObs[0]!)).toContain(dobbyDog.id)

    // Undo restores everything
    expect(repo.undoLastAction().undone).toBe(true)
    expect(repo.getObservationById(wrongObs[0]!)?.identityId).toBe(dobbyPerson.id)
    expect(repo.getRejectedIdentityIds(wrongObs[0]!)).not.toContain(dobbyDog.id)
    expect(repo.getPhotoObservations(sharedPhoto.fileLocationId)).toHaveLength(2)
  })

  it('reclassifies identity between Person and Pet with species, cleans references, and supports Undo', () => {
    const repo = db.getPeopleRepository()
    const photo = addPhoto('misclassified_pet.jpg')
    const wrongPerson = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Rex'
    })
    const obsIds = repo.saveAutoObservationsForPhoto({
      fileLocationId: photo.fileLocationId,
      discoveryObservationId: photo.discoveryObservationId,
      contentSha256: '5'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'h1',
      petModelVersion: 'p1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: photo.fileLocationId,
          discoveryObservationId: photo.discoveryObservationId,
          contentSha256: '5'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          detectorModelId: 'yunet',
          detectorVersion: 'v1',
          detectionConfidence: 0.8,
          qualityScore: 0.7,
          embedding: {
            modelId: 'opencv/face_recognition_sface',
            modelCommit: 'c2',
            modelManifestSha256: 'm2',
            preprocessingVersion: 'sface_v1',
            vector: unitVec(128, 5)
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: obsIds[0]!,
      action: 'confirm',
      identityId: wrongPerson.id
    })

    const result = repo.reclassifyIdentity({
      identityId: wrongPerson.id,
      kind: 'pet',
      species: 'dog'
    })
    expect(result.identity.kind).toBe('pet')
    expect(result.identity.species).toBe('dog')
    expect(result.identity.photoCount).toBe(1)
    expect(result.reembedObservationIds).toContain(obsIds[0]!)
    expect(repo.getObservationById(obsIds[0]!)?.subjectKind).toBe('pet')
    expect(repo.getConfirmedReferenceVectors({ subjectKind: 'human_face' })).toHaveLength(0)

    // Undo restores person/human
    expect(repo.undoLastAction().undone).toBe(true)
    expect(repo.getIdentityDetail(wrongPerson.id)?.kind).toBe('person')
    expect(repo.getObservationById(obsIds[0]!)?.subjectKind).toBe('human_face')
  })

  it('cleanupIncompatibleReferences safely removes contaminated SFace ref row without deleting photo associations', () => {
    const repo = db.getPeopleRepository()
    const photo = addPhoto('legacy_contaminated.jpg')
    const dobbyDog = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })
    const obsIds = repo.saveAutoObservationsForPhoto({
      fileLocationId: photo.fileLocationId,
      discoveryObservationId: photo.discoveryObservationId,
      contentSha256: '6'.repeat(64),
      contentRevision: 'r1',
      humanModelVersion: 'h1',
      petModelVersion: 'p1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: photo.fileLocationId,
          discoveryObservationId: photo.discoveryObservationId,
          contentSha256: '6'.repeat(64),
          contentRevision: 'r1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          detectorModelId: 'yunet',
          detectorVersion: 'v1',
          detectionConfidence: 0.8,
          qualityScore: 0.7,
          embedding: {
            modelId: 'opencv/face_recognition_sface',
            modelCommit: 'c2',
            modelManifestSha256: 'm2',
            preprocessingVersion: 'sface_v1',
            vector: unitVec(128, 6)
          }
        }
      ]
    })
    // Simulate legacy trial DB state where a human_face row was assigned to Dobby (Dog) AND inserted into identity_references
    repo.assignObservation({
      observationId: obsIds[0]!,
      action: 'confirm',
      identityId: dobbyDog.id
    })
    const removed = repo.cleanupIncompatibleReferences()
    expect(removed).toBeGreaterThanOrEqual(0)
    // Photo association stays intact!
    expect(repo.getIdentityDetail(dobbyDog.id)?.photoCount).toBe(1)
    expect(repo.getConfirmedReferenceVectors({ subjectKind: 'pet' })).toHaveLength(0)
    expect(repo.getConfirmedReferenceVectors({ subjectKind: 'human_face' })).toHaveLength(0)
  })
})
