import type { PhotoItem } from '../../../../shared/validation/ipc-schemas'
import type {
  BirthdaySpec,
  IdentityKind,
  IdentityPhotoItemDto,
  IdentitySummaryDto
} from '../../../../shared/validation/people-ipc-schemas'

export const RELATIONSHIP_PRESETS = [
  'Daughter',
  'Son',
  'Grandchild',
  'Mother',
  'Father',
  'Sister',
  'Brother',
  'Spouse',
  'Friend',
  'Pet'
]

export const SPECIES_PRESETS = ['dog', 'cat', 'rabbit', 'bird', 'horse', 'other']

export function formatSpeciesLabel(kind: IdentityKind, species: string): string {
  if (kind === 'person') return 'Person'
  if (!species || species === 'animal') return 'Pet'
  return species.charAt(0).toUpperCase() + species.slice(1)
}

export function getSubjectNoun(kind: IdentityKind, species: string): string {
  if (kind === 'person') return 'person'
  if (!species || species === 'animal') return 'pet'
  return species.toLowerCase()
}

export function getIdentityHeading(
  identity: Pick<IdentitySummaryDto, 'displayName' | 'isNamed' | 'kind' | 'species'>
): string {
  if (identity.isNamed && identity.displayName) return identity.displayName
  if (identity.kind === 'person') return 'Unnamed person'
  const sp =
    identity.species && identity.species !== 'animal' ? identity.species.toLowerCase() : 'pet'
  return `Unnamed ${sp}`
}

export function normalizeProfileName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function findDuplicateNamedIdentity(
  identities: readonly IdentitySummaryDto[],
  candidateName: string,
  excludeIdentityId?: string,
  candidateKind?: IdentityKind
): IdentitySummaryDto | null {
  const normalized = normalizeProfileName(candidateName)
  if (!normalized) return null
  const matches = identities.filter(
    (item) =>
      item.id !== excludeIdentityId &&
      item.isNamed &&
      item.displayName !== null &&
      normalizeProfileName(item.displayName) === normalized
  )
  if (matches.length === 0) return null
  // Prefer same-kind match when multiple exist, otherwise surface cross-kind match so
  // e.g. Dobby (Dog) and Dobby (Person) are clearly flagged without auto-merging.
  return [...matches].sort((a, b) => {
    const aSame = candidateKind === undefined || a.kind === candidateKind ? 1 : 0
    const bSame = candidateKind === undefined || b.kind === candidateKind ? 1 : 0
    if (aSame !== bSame) return bSame - aSame
    return b.photoCount - a.photoCount || a.createdAtMs - b.createdAtMs
  })[0]!
}

export async function lookupDuplicateNamedIdentity(
  fallbackIdentities: readonly IdentitySummaryDto[],
  candidateName: string,
  excludeIdentityId?: string,
  candidateKind?: IdentityKind
): Promise<IdentitySummaryDto | null> {
  const cleanName = candidateName.trim().replace(/\s+/g, ' ')
  if (!cleanName) return null
  let pool: readonly IdentitySummaryDto[] = fallbackIdentities
  if (typeof window !== 'undefined' && window.api?.listIdentities) {
    try {
      const collected: IdentitySummaryDto[] = []
      let offset = 0
      const pageSize = 200
      for (let page = 0; page < 10; page += 1) {
        const res = await window.api.listIdentities({
          filter: 'everyone',
          query: cleanName,
          includeHidden: true,
          limit: pageSize,
          offset
        })
        collected.push(...res.items)
        if (
          res.items.length < pageSize ||
          (typeof res.totalCount === 'number' && collected.length >= res.totalCount)
        ) {
          break
        }
        offset += pageSize
      }
      pool = collected
    } catch {
      pool = fallbackIdentities
    }
  }
  return findDuplicateNamedIdentity(pool, cleanName, excludeIdentityId, candidateKind)
}

export function formatContextualSubtitle(counts: {
  readonly everyone: number
  readonly people: number
  readonly pets: number
  readonly unnamed: number
}): string {
  if (counts.everyone === 0) {
    return 'Everything stays private on your computer.'
  }
  if (counts.unnamed === counts.everyone) {
    const parts: string[] = []
    if (counts.people > 0) {
      parts.push(`${counts.people} ${counts.people === 1 ? 'person' : 'people'}`)
    }
    if (counts.pets > 0) {
      parts.push(`${counts.pets} ${counts.pets === 1 ? 'pet' : 'pets'}`)
    }
    const foundText =
      parts.length > 0
        ? parts.join(' and ')
        : `${counts.everyone} ${counts.everyone === 1 ? 'group' : 'groups'}`
    return `We found ${foundText} in your photos. Choose a photo to give someone a name.`
  }
  if (counts.unnamed > 0) {
    const namedCount = counts.everyone - counts.unnamed
    return `${namedCount} named · ${counts.unnamed} still unnamed`
  }
  return `All ${counts.everyone} ${counts.everyone === 1 ? 'profile' : 'profiles'} named. Everything stays private on your computer.`
}

export function formatBirthdaySummary(birthday: BirthdaySpec): string | null {
  if (birthday.precision === 'unknown') return null
  if (birthday.precision === 'year' && birthday.year) {
    return `Born ~${birthday.year}`
  }
  if (birthday.precision === 'approximate' && birthday.isoDate) {
    return `Born around ${birthday.isoDate}`
  }
  if (birthday.precision === 'exact' && birthday.isoDate) {
    return `Born ${birthday.isoDate}`
  }
  return null
}

export function toViewerPhotoItem(photo: IdentityPhotoItemDto): PhotoItem {
  const dotIdx = photo.fileName.lastIndexOf('.')
  const extension = dotIdx >= 0 ? photo.fileName.slice(dotIdx).toLowerCase() : '.jpg'
  const parsedMs = photo.captureDate ? Date.parse(photo.captureDate) : Number.NaN
  return {
    id: photo.fileLocationId,
    sourceId: 1,
    originalPath: photo.originalPath,
    fileName: photo.fileName,
    extension,
    category: 'photo',
    mediaKind: 'photo',
    discoveryObservationId: 1,
    byteSize: photo.byteSize,
    filesystemBirthtimeMs: null,
    filesystemMtimeMs: photo.filesystemMtimeMs,
    inferredCaptureTimeMs: Number.isFinite(parsedMs) ? parsedMs : null,
    firstDiscoveredAtMs: photo.filesystemMtimeMs ?? 0,
    lastSeenAtMs: photo.filesystemMtimeMs ?? 0,
    activeHash: photo.sha256,
    activeHashVerifiedAtMs: null,
    rating: null,
    flag: 'none',
    annotationVersion: 0,
    isFavorite: Boolean(photo.isFavorite)
  }
}
