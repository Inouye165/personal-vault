import type { DatabaseSync } from 'node:sqlite'

export interface SubjectSearch {
  subjectIds: string[]
  subjectAge?: { from: string; until: string }
  excludeOtherDogs?: boolean
  subjectOrder?: 'asc' | 'desc'
  subjectNotice?: string
  noSubjectResults?: boolean
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isValidIsoDate(iso: string): boolean {
  if (!ISO_DATE_RE.test(iso)) return false
  const parsed = new Date(iso + 'T00:00:00Z')
  if (Number.isNaN(parsed.getTime())) return false
  return parsed.toISOString().slice(0, 10) === iso
}

function addMonths(iso: string, months: number) {
  const d = new Date(iso + 'T00:00:00Z')
  const day = d.getUTCDate()
  d.setUTCMonth(d.getUTCMonth() + months, 1)
  const end = new Date(d)
  end.setUTCMonth(end.getUTCMonth() + 1, 0)
  d.setUTCDate(Math.min(day, end.getUTCDate()))
  return d.toISOString().slice(0, 10)
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  'twenty-one': 21,
  'twenty-two': 22,
  'twenty-three': 23,
  'twenty-four': 24
}

function months(value: string, unit: string) {
  const n = /^\d+$/.test(value) ? Number(value) : (NUMBER_WORDS[value] ?? -1)
  return n * (unit.startsWith('year') ? 12 : 1)
}
const blocked = (subjectNotice: string): SubjectSearch => ({
  subjectIds: [],
  noSubjectResults: true,
  subjectNotice
})

function getRecognitionCoverageNotice(
  db: DatabaseSync,
  requirements: { needsHuman: boolean; needsPet: boolean }
): string | null {
  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM file_locations f
       JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
       WHERE f.category = 'photo' AND f.media_kind = 'photo';`
    )
    .get() as { cnt?: number } | undefined
  const totalEligible = Number(totalRow?.cnt ?? 0)
  if (totalEligible <= 0) return null

  const modalityClauses: string[] = []
  if (requirements.needsHuman) modalityClauses.push('c.human_model_version IS NOT NULL')
  if (requirements.needsPet) modalityClauses.push('c.pet_model_version IS NOT NULL')
  const modalityFilter = modalityClauses.length ? `AND ${modalityClauses.join(' AND ')}` : ''

  const analyzedRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM identity_photo_coverage c
       JOIN file_locations f ON f.id = c.file_location_id
       JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
       WHERE f.category = 'photo'
         AND f.media_kind = 'photo'
         AND c.discovery_observation_id = d.id
         AND c.status IN ('analyzed', 'no_subjects')
         ${modalityFilter};`
    )
    .get() as { cnt?: number } | undefined
  const analyzedCount = Number(analyzedRow?.cnt ?? 0)
  if (analyzedCount >= totalEligible) return null
  if (analyzedCount === 0) {
    return 'People & Pets recognition has not scanned your photos yet, so results may be incomplete.'
  }
  const remaining = totalEligible - analyzedCount
  return `${remaining} photo${remaining === 1 ? '' : 's'} still need${remaining === 1 ? 's' : ''} People & Pets recognition, so results may be incomplete.`
}

export function resolveSubjectSearch(db: DatabaseSync, query: string): SubjectSearch | null {
  const text = query.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!text || text.length > 500) return null
  const lookup =
    db.prepare(`SELECT i.id,i.kind,i.species,i.birth_precision,i.birth_date_iso FROM identities i
  WHERE i.is_named=1 AND i.is_hidden=0 AND i.is_ignored_unknown=0 AND i.merged_into_identity_id IS NULL
  AND (i.normalized_name=? OR EXISTS (SELECT 1 FROM identity_aliases a WHERE a.identity_id=i.id AND a.normalized_alias=?)
  OR EXISTS (SELECT 1 FROM identity_relationships r WHERE r.identity_id=i.id AND r.related_to_identity_id IS NULL AND r.normalized_label IN (?,?)))
  LIMIT 2`)

  const find = (s: string) => lookup.all(s, s, s, s.replace(/^my /, ''))
  const ambiguous = () =>
    blocked(
      'More than one person or pet matches. Search with a unique name or alias from People & Pets.'
    )
  let phrase = text
  let matches = find(text)
  if (!matches.length) {
    phrase = text.replace(/^(?:show me |find )?(?:(?:photos|pictures|images) (?:of|with) )?/, '')
    if (phrase !== text) matches = find(phrase)
  }

  let subjectIds: string[]
  let matchedRows: Array<Record<string, unknown>>
  let order: RegExpMatchArray | null = null
  let exclude = false
  let puppy = false
  let range: RegExpMatchArray | null = null

  if (matches.length) {
    if (matches.length > 1) return ambiguous()
    subjectIds = [String(matches[0]!.id)]
    matchedRows = [matches[0]!]
  } else {
    let matchedModifier = true
    while (matchedModifier) {
      matchedModifier = false
      if (!order) {
        const orderMatch = phrase.match(/ (?:from )?(earliest to latest|latest to earliest)$/)
        if (orderMatch) {
          order = orderMatch
          phrase = phrase.slice(0, orderMatch.index)
          matchedModifier = true
          continue
        }
      }
      if (!exclude && phrase.endsWith(' without other dogs')) {
        exclude = true
        phrase = phrase.slice(0, -' without other dogs'.length)
        matchedModifier = true
        continue
      }
      if (!puppy && !range && phrase.endsWith(' as a puppy')) {
        puppy = true
        phrase = phrase.slice(0, -' as a puppy'.length)
        matchedModifier = true
        continue
      }
      if (!puppy && !range) {
        const rangeMatch = phrase.match(
          / (?:between |from )?([a-z]+(?:-[a-z]+)?|\d{1,3}) (months?|years?) (?:and|to) ([a-z]+(?:-[a-z]+)?|\d{1,3}) (months?|years?)(?: old)?$/
        )
        if (rangeMatch) {
          range = rangeMatch
          phrase = phrase.slice(0, rangeMatch.index)
          matchedModifier = true
        }
      }
    }

    const whole = find(phrase)
    const parts = whole.length
      ? [phrase]
      : phrase.replace(/ together$/, '').split(/ (?:and|with|&) /)
    if (parts.length > 6) return null
    const rows = whole.length ? [whole] : parts.map(find)
    if (rows.some((r) => !r.length)) return null
    if (rows.some((r) => r.length > 1)) return ambiguous()
    subjectIds = [...new Set(rows.map((r) => String(r[0]!.id)))]
    matchedRows = rows.map((r) => r[0]!)
    matches = rows[0]!
  }

  const result: SubjectSearch = { subjectIds }
  const notes: string[] = []
  if (order) {
    result.subjectOrder = order[1] === 'earliest to latest' ? 'asc' : 'desc'
    notes.push(
      result.subjectOrder === 'asc'
        ? 'Oldest first. Undated photos appear last.'
        : 'Newest first. Undated photos appear last.'
    )
  }
  if (exclude) {
    result.excludeOtherDogs = true
    notes.push('Only photos with no other detected dogs are shown. Recognition can miss dogs.')
  }
  if (puppy || range) {
    const row = matches[0]!
    if (subjectIds.length !== 1)
      return blocked('Search for one person or pet at a time when filtering by age.')
    if (puppy && row.species !== 'dog') return blocked('Use a dog’s name for a puppy search.')
    if (
      row.birth_precision !== 'exact' ||
      typeof row.birth_date_iso !== 'string' ||
      !isValidIsoDate(row.birth_date_iso)
    )
      return blocked('Add an exact birthday in People & Pets to search by age.')
    const from = range ? months(range[1]!, range[2]!) : 0
    const until = range ? months(range[3]!, range[4]!) : 12
    if (from < 0 || until <= from || until > 2400)
      return blocked('Enter a younger age first, for example 6 months to 1 year.')
    result.subjectAge = {
      from: addMonths(row.birth_date_iso, from),
      until: addMonths(row.birth_date_iso, until)
    }
    notes.push(
      puppy
        ? 'Puppy means under one year old. Only photos with an exact date are shown.'
        : 'Only photos with an exact date are shown, up to but excluding the older age.'
    )
  }
  const coverageNotice = getRecognitionCoverageNotice(db, {
    needsHuman: matchedRows.some((r) => r.kind === 'person'),
    needsPet: Boolean(exclude) || matchedRows.some((r) => r.kind === 'pet')
  })
  if (coverageNotice) notes.push(coverageNotice)
  if (notes.length) result.subjectNotice = notes.join(' ').slice(0, 500)
  return result
}
