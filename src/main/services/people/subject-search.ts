import type { DatabaseSync } from 'node:sqlite'

export interface SubjectSearch {
  subjectIds: string[]
  subjectAge?: { from: string; until: string }
  excludeOtherDogs?: boolean
  subjectOrder?: 'asc' | 'desc'
  subjectNotice?: string
  noSubjectResults?: boolean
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

const words = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ')
function months(value: string, unit: string) {
  const n = Number.isNaN(Number(value)) ? words.indexOf(value) : Number(value)
  return n * (unit.startsWith('year') ? 12 : 1)
}
const blocked = (subjectNotice: string): SubjectSearch => ({
  subjectIds: [],
  noSubjectResults: true,
  subjectNotice
})

export function resolveSubjectSearch(db: DatabaseSync, query: string): SubjectSearch | null {
  const text = query.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!text || text.length > 500) return null
  const lookup =
    db.prepare(`SELECT i.id,i.species,i.birth_precision,i.birth_date_iso FROM identities i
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
  if (matches.length)
    return matches.length === 1 ? { subjectIds: [String(matches[0]!.id)] } : ambiguous()
  const order = phrase.match(/ (?:from )?(earliest to latest|latest to earliest)$/)
  if (order) phrase = phrase.slice(0, order.index)
  const exclude = phrase.endsWith(' without other dogs')
  if (exclude) phrase = phrase.slice(0, -' without other dogs'.length)
  const puppy = phrase.endsWith(' as a puppy')
  const range = phrase.match(
    / (?:between |from )?([a-z]+|\d{1,3}) (months?|years?) (?:and|to) ([a-z]+|\d{1,3}) (months?|years?)(?: old)?$/
  )
  if (puppy) phrase = phrase.slice(0, -' as a puppy'.length)
  else if (range) phrase = phrase.slice(0, range.index)
  const whole = find(phrase)
  const parts = whole.length ? [phrase] : phrase.replace(/ together$/, '').split(/ (?:and|with|&) /)
  if (parts.length > 6) return null
  const rows = whole.length ? [whole] : parts.map(find)
  if (rows.some((r) => !r.length)) return null
  if (rows.some((r) => r.length > 1)) return ambiguous()
  const subjectIds = [...new Set(rows.map((r) => String(r[0]!.id)))]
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
    const row = rows[0]![0]!
    if (subjectIds.length !== 1)
      return blocked('Search for one person or pet at a time when filtering by age.')
    if (puppy && row.species !== 'dog') return blocked('Use a dog’s name for a puppy search.')
    if (row.birth_precision !== 'exact' || typeof row.birth_date_iso !== 'string')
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
  if (notes.length) result.subjectNotice = notes.join(' ')
  return result
}
