import type { DatabaseSync } from 'node:sqlite'
import { addCalendarMonths } from '../../../shared/date-utils'
import type {
  InterpretedAgeFilter,
  InterpretedSubjectFilter,
  ResolvedSubjectSelection,
  SubjectDisambiguationCandidate,
  SubjectDisambiguationGroup
} from '../../../shared/validation/ipc-schemas'
import type { NormalizedBbox } from '../../../shared/validation/people-ipc-schemas'
import { currentIdentityObservationSql } from './identity-observation-policy'

export interface SubjectSearch {
  subjectIds: string[]
  excludeSubjectIds?: string[]
  subjectAge?: { from: string | null; until: string | null }
  excludeOtherDogs?: boolean
  excludeOtherSubjects?: boolean
  subjectOrder?: 'asc' | 'desc'
  subjectNotice?: string
  noSubjectResults?: boolean
}

export interface ExtractedSubjectQueryParts {
  subjects: InterpretedSubjectFilter[]
  excludedSubjects: InterpretedSubjectFilter[]
  together: boolean
  age: InterpretedAgeFilter | null
  excludeOtherDogs: boolean
  excludeOtherSubjects: boolean
  sortOrder: 'asc' | 'desc' | null
  ambiguousGroups: SubjectDisambiguationGroup[]
  remainingText: string
  subjectNotice?: string
  unsupportedNotice?: string
  noSubjectResults: boolean
  needsHumanCoverage: boolean
  needsPetCoverage: boolean
}

interface IdentityLookupRow {
  id: string
  display_name: string
  normalized_name: string
  kind: 'person' | 'pet'
  species: string
  birth_precision: string
  birth_date_iso: string | null
  preferred_observation_id: string | null
  preferred_file_location_id: number | null
  bbox_x: number | null
  bbox_y: number | null
  bbox_w: number | null
  bbox_h: number | null
  photo_count: number
  earliest_date: string | null
  latest_date: string | null
  matched_via: 'name' | 'alias' | 'relationship'
  matched_label: string
  rel_labels: string | null
  alias_labels: string | null
}

interface IdentitySearchEntry {
  row: IdentityLookupRow
  terms: Array<{ normalized: string; label: string; via: 'name' | 'alias' | 'relationship' }>
  relationshipsWithTarget: Array<{ normalizedLabel: string; targetId: string }>
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function normalizeSearchText(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function isValidIsoDate(iso: string): boolean {
  if (!ISO_DATE_RE.test(iso)) return false
  const parsed = new Date(iso + 'T00:00:00Z')
  if (Number.isNaN(parsed.getTime())) return false
  return parsed.toISOString().slice(0, 10) === iso
}

function addMonths(iso: string, months: number): string {
  return addCalendarMonths(iso, months)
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

const NUM_PATTERN =
  '(?:twenty-[a-z]+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\\d{1,3})'

function parseNumberToken(value: string): number {
  const v = value.toLowerCase()
  if (/^\d+$/.test(v)) return Number(v)
  return NUMBER_WORDS[v] ?? -1
}

function monthsFromToken(value: string, unit: string): number {
  const n = parseNumberToken(value)
  if (n < 0) return -1
  return n * (unit.toLowerCase().startsWith('year') ? 12 : 1)
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formatAgeUnit(m: number): string {
  if (m === 0) return 'birth'
  if (m % 12 === 0) {
    const y = m / 12
    return y === 1 ? '1 year' : `${y} years`
  }
  return m === 1 ? '1 month' : `${m} months`
}

function toBbox(row: IdentityLookupRow): NormalizedBbox | null {
  if (
    row.bbox_x === null ||
    row.bbox_y === null ||
    row.bbox_w === null ||
    row.bbox_h === null ||
    row.bbox_w <= 0 ||
    row.bbox_h <= 0
  ) {
    return null
  }
  return {
    x: Math.max(0, Math.min(1, row.bbox_x)),
    y: Math.max(0, Math.min(1, row.bbox_y)),
    w: Math.max(0.001, Math.min(1, row.bbox_w)),
    h: Math.max(0.001, Math.min(1, row.bbox_h))
  }
}

function buildDistinguishingHint(
  row: IdentityLookupRow,
  matchedVia: 'name' | 'alias' | 'relationship',
  matchedLabel: string
): string | null {
  const parts: string[] = []
  if (row.kind === 'pet') {
    parts.push(row.species.charAt(0).toUpperCase() + row.species.slice(1))
  } else {
    parts.push('Person')
  }
  if (row.photo_count > 0) {
    parts.push(`${row.photo_count} photo${row.photo_count === 1 ? '' : 's'}`)
  }
  if (row.earliest_date && row.latest_date) {
    const y1 = row.earliest_date.slice(0, 4)
    const y2 = row.latest_date.slice(0, 4)
    parts.push(y1 === y2 ? y1 : `${y1}–${y2}`)
  }
  if (matchedVia === 'alias') {
    parts.push(`Also known as ${matchedLabel}`)
  } else if (row.alias_labels) {
    const firstAlias = row.alias_labels.split('||').filter(Boolean)[0]
    if (firstAlias) parts.push(`aka ${firstAlias}`)
  }
  if (row.rel_labels) {
    const firstRel = row.rel_labels.split('||').filter(Boolean)[0]
    if (firstRel) parts.push(firstRel)
  }
  return parts.length > 0 ? parts.join(' · ').slice(0, 200) : null
}

function toSubjectFilter(
  row: IdentityLookupRow,
  matchedTerm: string,
  matchedVia: 'name' | 'alias' | 'relationship',
  role: 'include' | 'exclude'
): InterpretedSubjectFilter {
  return {
    identityId: row.id,
    displayName: row.display_name,
    kind: row.kind,
    species: row.species,
    matchedTerm: matchedTerm.slice(0, 120),
    matchedVia,
    role,
    preferredFileLocationId: row.preferred_file_location_id,
    preferredBbox: toBbox(row)
  }
}

function toDisambiguationCandidate(
  row: IdentityLookupRow,
  matchedVia: 'name' | 'alias' | 'relationship',
  matchedLabel: string
): SubjectDisambiguationCandidate {
  return {
    identityId: row.id,
    displayName: row.display_name,
    kind: row.kind,
    species: row.species,
    photoCount: row.photo_count,
    matchedVia,
    matchedLabel: matchedLabel.slice(0, 120),
    preferredFileLocationId: row.preferred_file_location_id,
    preferredBbox: toBbox(row),
    earliestCaptureDate: row.earliest_date,
    latestCaptureDate: row.latest_date,
    distinguishingHint: buildDistinguishingHint(row, matchedVia, matchedLabel)
  }
}

export function getRecognitionCoverageNotice(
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

function loadVisibleNamedIdentities(db: DatabaseSync): IdentitySearchEntry[] {
  const rows = db
    .prepare(
      `SELECT
        i.id,
        i.display_name,
        i.normalized_name,
        i.kind,
        i.species,
        i.birth_precision,
        i.birth_date_iso,
        i.preferred_observation_id,
        COALESCE(pref_obs.file_location_id, fallback_obs.file_location_id) AS preferred_file_location_id,
        COALESCE(pref_obs.bbox_x, fallback_obs.bbox_x) AS bbox_x,
        COALESCE(pref_obs.bbox_y, fallback_obs.bbox_y) AS bbox_y,
        COALESCE(pref_obs.bbox_w, fallback_obs.bbox_w) AS bbox_w,
        COALESCE(pref_obs.bbox_h, fallback_obs.bbox_h) AS bbox_h,
        (SELECT COUNT(DISTINCT o.file_location_id)
         FROM identity_observations o
         JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         WHERE o.identity_id = i.id AND o.is_active = 1
           AND ${currentIdentityObservationSql('o', 'h', 'd')}
           AND o.assignment_state IN ('confirmed', 'auto_matched')) AS photo_count,
        (SELECT MIN(CASE WHEN uda.date_precision = 'unreliable_exif' THEN uda.date_from ELSE COALESCE(uda.date_from, tm.capture_calendar_date) END)
         FROM identity_observations o
         JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
         LEFT JOIN photo_technical_metadata tm ON tm.id = (
           SELECT t.id FROM photo_technical_metadata t
           WHERE t.file_location_id = o.file_location_id AND t.is_current = 1
           ORDER BY t.parser_recipe_version DESC, t.id DESC LIMIT 1)
         WHERE o.identity_id = i.id AND o.is_active = 1
           AND ${currentIdentityObservationSql('o', 'h', 'd')}
           AND o.assignment_state IN ('confirmed', 'auto_matched')) AS earliest_date,
        (SELECT MAX(CASE WHEN uda.date_precision = 'unreliable_exif' THEN uda.date_from ELSE COALESCE(uda.date_from, tm.capture_calendar_date) END)
         FROM identity_observations o
         JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
         LEFT JOIN photo_technical_metadata tm ON tm.id = (
           SELECT t.id FROM photo_technical_metadata t
           WHERE t.file_location_id = o.file_location_id AND t.is_current = 1
           ORDER BY t.parser_recipe_version DESC, t.id DESC LIMIT 1)
         WHERE o.identity_id = i.id AND o.is_active = 1
           AND ${currentIdentityObservationSql('o', 'h', 'd')}
           AND o.assignment_state IN ('confirmed', 'auto_matched')) AS latest_date,
        (SELECT GROUP_CONCAT(r.relationship_label, '||')
         FROM identity_relationships r
         WHERE r.identity_id = i.id AND r.related_to_identity_id IS NULL) AS rel_labels,
        (SELECT GROUP_CONCAT(a.alias, '||')
         FROM identity_aliases a
         WHERE a.identity_id = i.id) AS alias_labels
      FROM identities i
      LEFT JOIN identity_observations pref_obs
        ON pref_obs.id = i.preferred_observation_id
       AND pref_obs.is_active = 1
       AND EXISTS (
         SELECT 1 FROM discovery_observations pd
         LEFT JOIN hash_observations ph ON ph.discovery_observation_id = pd.id AND ph.is_active = 1
         WHERE pd.file_location_id = pref_obs.file_location_id
           AND pd.is_current = 1
           AND ${currentIdentityObservationSql('pref_obs', 'ph', 'pd')}
       )
      LEFT JOIN identity_observations fallback_obs
        ON fallback_obs.id = (
          SELECT o2.id FROM identity_observations o2
          JOIN discovery_observations d2 ON d2.file_location_id = o2.file_location_id AND d2.is_current = 1
          LEFT JOIN hash_observations h2 ON h2.discovery_observation_id = d2.id AND h2.is_active = 1
          WHERE o2.identity_id = i.id AND o2.is_active = 1
            AND ${currentIdentityObservationSql('o2', 'h2', 'd2')}
            AND o2.assignment_state IN ('confirmed', 'auto_matched')
          ORDER BY CASE WHEN o2.assignment_state = 'confirmed' THEN 0 ELSE 1 END,
                   COALESCE(o2.quality_score, 0) DESC, o2.id ASC
          LIMIT 1
        )
      WHERE i.is_named = 1
        AND i.is_hidden = 0
        AND i.is_ignored_unknown = 0
        AND i.merged_into_identity_id IS NULL
      ORDER BY i.display_name ASC, i.id ASC;`
    )
    .all() as unknown as Array<Omit<IdentityLookupRow, 'matched_via' | 'matched_label'>>

  if (rows.length === 0) return []

  const aliasesById = new Map<string, Array<{ alias: string; normalized: string }>>()
  const aliasRows = db
    .prepare('SELECT identity_id, alias, normalized_alias FROM identity_aliases;')
    .all() as Array<{ identity_id: string; alias: string; normalized_alias: string }>
  for (const a of aliasRows) {
    const list = aliasesById.get(a.identity_id) ?? []
    list.push({ alias: a.alias, normalized: normalizeSearchText(a.normalized_alias || a.alias) })
    aliasesById.set(a.identity_id, list)
  }

  const relsById = new Map<
    string,
    Array<{ label: string; normalized: string; targetId: string | null }>
  >()
  const relRows = db
    .prepare(
      'SELECT identity_id, related_to_identity_id, relationship_label, normalized_label FROM identity_relationships;'
    )
    .all() as Array<{
    identity_id: string
    related_to_identity_id: string | null
    relationship_label: string
    normalized_label: string
  }>
  for (const r of relRows) {
    const list = relsById.get(r.identity_id) ?? []
    list.push({
      label: r.relationship_label,
      normalized: normalizeSearchText(r.normalized_label || r.relationship_label),
      targetId: r.related_to_identity_id
    })
    relsById.set(r.identity_id, list)
  }

  return rows.map((raw) => {
    const row: IdentityLookupRow = {
      ...raw,
      photo_count: Number(raw.photo_count ?? 0),
      preferred_file_location_id:
        raw.preferred_file_location_id !== null && raw.preferred_file_location_id !== undefined
          ? Number(raw.preferred_file_location_id)
          : null,
      matched_via: 'name',
      matched_label: raw.display_name
    }
    const terms: IdentitySearchEntry['terms'] = []
    const normName = normalizeSearchText(row.normalized_name || row.display_name)
    if (normName) {
      terms.push({ normalized: normName, label: row.display_name, via: 'name' })
    }
    for (const a of aliasesById.get(row.id) ?? []) {
      if (a.normalized) {
        terms.push({ normalized: a.normalized, label: a.alias, via: 'alias' })
      }
    }
    const relationshipsWithTarget: IdentitySearchEntry['relationshipsWithTarget'] = []
    for (const r of relsById.get(row.id) ?? []) {
      if (r.normalized) {
        if (r.targetId === null) {
          terms.push({ normalized: r.normalized, label: r.label, via: 'relationship' })
        } else {
          relationshipsWithTarget.push({ normalizedLabel: r.normalized, targetId: r.targetId })
        }
      }
    }
    return { row, terms, relationshipsWithTarget }
  })
}

const KNOWN_RELATIONSHIP_NOUNS = new Set([
  'daughter',
  'son',
  'child',
  'kid',
  'wife',
  'husband',
  'spouse',
  'partner',
  'mom',
  'mother',
  'dad',
  'father',
  'parent',
  'sister',
  'brother',
  'grandchild',
  'granddaughter',
  'grandson',
  'grandma',
  'grandmother',
  'grandpa',
  'grandfather',
  'aunt',
  'uncle',
  'cousin',
  'niece',
  'nephew',
  'friend',
  'dog',
  'puppy',
  'cat',
  'kitten',
  'pet',
  'bird',
  'rabbit',
  'horse'
])

const SPECIES_FALLBACK_NOUNS: Readonly<Record<string, string>> = {
  dog: 'dog',
  puppy: 'dog',
  cat: 'cat',
  kitten: 'cat',
  bird: 'bird',
  rabbit: 'rabbit',
  horse: 'horse'
}

const LEAD_IN_RE =
  /^(?:(?:please|can\s+you|could\s+you|would\s+you)\s+)*(?:show\s+me|find\s+me|get\s+me|give\s+me|bring\s+up|pull\s+up|search\s+for|look\s+for|find)\b\s*/i

const PHOTO_WRAPPER_RE =
  /^(?:(?:all|any|only)\s+)?(?:(?:the|my|our|these|those)\s+)?(?:photos?|pictures?|pics?|images?|snapshots?|shots?)(?:\s+(?:that\s+include|featuring|starring|showing|of|with|from|taken(?:\s+(?:of|with|from))?)\b)\s*/i

function stripLeadIns(input: string): string {
  let current = input.trim()
  let prev = ''
  while (current !== prev) {
    prev = current
    if (LEAD_IN_RE.test(current)) {
      const next = current.replace(LEAD_IN_RE, '').trim()
      if (next.length > 0) {
        current = next
        continue
      }
    }
    if (PHOTO_WRAPPER_RE.test(current)) {
      const next = current.replace(PHOTO_WRAPPER_RE, '').trim()
      if (next.length > 0) {
        current = next
      }
    }
  }
  return current
}

interface TermMatch {
  entry: IdentitySearchEntry
  matchedVia: 'name' | 'alias' | 'relationship'
  matchedLabel: string
}

function findMatchingIdentities(
  entries: readonly IdentitySearchEntry[],
  rawTerm: string,
  allowSpeciesFallback = false
): TermMatch[] {
  const norm = normalizeSearchText(rawTerm)
  if (!norm) return []
  const strippedMy = norm.replace(/^(?:my|our)\s+/, '')
  const matchedById = new Map<string, TermMatch>()

  const priority = (via: 'name' | 'alias' | 'relationship') =>
    via === 'name' ? 0 : via === 'alias' ? 1 : 2

  for (const entry of entries) {
    for (const term of entry.terms) {
      const isMatch =
        term.normalized === norm || (term.via === 'relationship' && term.normalized === strippedMy)
      if (!isMatch) continue
      const existing = matchedById.get(entry.row.id)
      if (!existing || priority(term.via) < priority(existing.matchedVia)) {
        matchedById.set(entry.row.id, {
          entry,
          matchedVia: term.via,
          matchedLabel: term.label
        })
      }
    }
  }

  if (matchedById.size === 0 && allowSpeciesFallback && /^my\s+/.test(norm)) {
    const species = SPECIES_FALLBACK_NOUNS[strippedMy]
    if (species) {
      for (const entry of entries) {
        if (entry.row.kind === 'pet' && entry.row.species.toLowerCase() === species) {
          matchedById.set(entry.row.id, {
            entry,
            matchedVia: 'relationship',
            matchedLabel: rawTerm.trim()
          })
        }
      }
    }
  }

  return Array.from(matchedById.values()).sort(
    (a, b) =>
      b.entry.row.photo_count - a.entry.row.photo_count ||
      a.entry.row.display_name.localeCompare(b.entry.row.display_name) ||
      a.entry.row.id.localeCompare(b.entry.row.id)
  )
}

function cleanupResidual(text: string): string {
  let cleaned = text.replace(/\s+/g, ' ').trim()
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned
      .replace(
        /^(?:(?:and|with|&|,|together|of|for|from|when|was|were|is|are|had|photos?|pictures?|pics?|images?)\b\s*)+/i,
        ''
      )
      .replace(/\s*\b(?:and|with|&|,|together|when|was|were|is|are)$/i, '')
      .replace(/^[,.\-–—:;?!]+|[,.\-–—:;?!]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }
  return cleaned
}

interface PendingAgeSpec {
  kind: InterpretedAgeFilter['kind']
  fromMonths: number | null
  untilMonths: number | null
  requiresSpecies?: string
  rawLabel: string
}

function extractSortOrder(text: string): {
  text: string
  sortOrder: 'asc' | 'desc' | null
} {
  const patterns: Array<{ re: RegExp; dir: 'asc' | 'desc' }> = [
    { re: /\b(?:from\s+)?earliest\s+to\s+latest\b/i, dir: 'asc' },
    { re: /\b(?:from\s+)?oldest\s+to\s+newest\b/i, dir: 'asc' },
    { re: /\b(?:sorted?\s+(?:by\s+)?)?(?:oldest|earliest)\s+first\b/i, dir: 'asc' },
    { re: /\b(?:in\s+)?chronological(?:\s+order)?\b/i, dir: 'asc' },
    { re: /\b(?:from\s+)?latest\s+to\s+earliest\b/i, dir: 'desc' },
    { re: /\b(?:from\s+)?newest\s+to\s+oldest\b/i, dir: 'desc' },
    { re: /\b(?:sorted?\s+(?:by\s+)?)?(?:newest|latest|most\s+recent)\s+first\b/i, dir: 'desc' }
  ]
  for (const { re, dir } of patterns) {
    const m = re.exec(text)
    if (m) {
      return {
        text: text.replace(m[0], ' ').replace(/\s+/g, ' ').trim(),
        sortOrder: dir
      }
    }
  }
  return { text, sortOrder: null }
}

function extractDogAndSoloExclusions(text: string): {
  text: string
  excludeOtherDogs: boolean
  excludeOtherSubjects: boolean
} {
  let working = text
  let excludeOtherDogs = false
  let excludeOtherSubjects = false

  const dogExclPatterns = [
    /\bwithout\s+(?:any\s+)?other\s+dogs?\b/i,
    /\b(?:with\s+)?no\s+other\s+dogs?\b/i,
    /\bexcluding\s+other\s+dogs?\b/i
  ]
  for (const re of dogExclPatterns) {
    if (re.test(working)) {
      excludeOtherDogs = true
      working = working.replace(re, ' ').replace(/\s+/g, ' ').trim()
    }
  }

  const soloPatterns = [
    /\bby\s+(?:himself|herself|themselves|itself)\b/i,
    /\bon\s+(?:his|her|their|its)\s+own\b/i,
    /\balone\b/i
  ]
  for (const re of soloPatterns) {
    if (re.test(working)) {
      excludeOtherSubjects = true
      working = working.replace(re, ' ').replace(/\s+/g, ' ').trim()
    }
  }

  return { text: working, excludeOtherDogs, excludeOtherSubjects }
}

function extractAgeSpec(text: string): {
  text: string
  ageSpec: PendingAgeSpec | null
} {
  const working = text

  // 1. "between X months/years and Y months/years (old)" / "from X months to Y years"
  const rangeRe = new RegExp(
    `\\b(?:between|from)?\\s*(${NUM_PATTERN})\\s+(months?|years?)\\s+(?:and|to)\\s+(${NUM_PATTERN})\\s+(months?|years?)(?:\\s+old)?\\b`,
    'i'
  )
  const rangeMatch = rangeRe.exec(working)
  if (rangeMatch && rangeMatch[1] && rangeMatch[2] && rangeMatch[3] && rangeMatch[4]) {
    const fromM = monthsFromToken(rangeMatch[1], rangeMatch[2])
    const untilM = monthsFromToken(rangeMatch[3], rangeMatch[4])
    return {
      text: working.replace(rangeMatch[0], ' ').replace(/\s+/g, ' ').trim(),
      ageSpec: {
        kind: 'range',
        fromMonths: fromM,
        untilMonths: untilM,
        rawLabel: `${formatAgeUnit(fromM)}–${formatAgeUnit(untilM)}`
      }
    }
  }

  // 2. "before <X> turned <N> (years?|months? old)?"
  const beforeTurnedRe = new RegExp(
    `\\bbefore\\s+(.+?)\\s+turned\\s+(${NUM_PATTERN})(?:\\s+(months?|years?))?(?:\\s+old)?\\b`,
    'i'
  )
  const beforeTurned = beforeTurnedRe.exec(working)
  if (beforeTurned && beforeTurned[2]) {
    const unit = beforeTurned[3] ?? 'years'
    const untilM = monthsFromToken(beforeTurned[2], unit)
    return {
      text: working
        .replace(beforeTurned[0], ` ${beforeTurned[1] ?? ''} `)
        .replace(/\s+/g, ' ')
        .trim(),
      ageSpec: {
        kind: 'before_age',
        fromMonths: 0,
        untilMonths: untilM,
        rawLabel: `Before ${formatAgeUnit(untilM)}`
      }
    }
  }

  // 3. "after <X> turned <N> (years?|months? old)?"
  const afterTurnedRe = new RegExp(
    `\\bafter\\s+(.+?)\\s+turned\\s+(${NUM_PATTERN})(?:\\s+(months?|years?))?(?:\\s+old)?\\b`,
    'i'
  )
  const afterTurned = afterTurnedRe.exec(working)
  if (afterTurned && afterTurned[2]) {
    const unit = afterTurned[3] ?? 'years'
    const fromM = monthsFromToken(afterTurned[2], unit)
    return {
      text: working
        .replace(afterTurned[0], ` ${afterTurned[1] ?? ''} `)
        .replace(/\s+/g, ' ')
        .trim(),
      ageSpec: {
        kind: 'after_age',
        fromMonths: fromM,
        untilMonths: null,
        rawLabel: `After ${formatAgeUnit(fromM)}`
      }
    }
  }

  // 4. "under <N> months?|years? (old)?" / "before turning <N>"
  const underRe = new RegExp(
    `\\b(?:under|younger\\s+than|before\\s+turning)\\s+(${NUM_PATTERN})(?:\\s+(months?|years?))?(?:\\s+old)?\\b`,
    'i'
  )
  const underMatch = underRe.exec(working)
  if (underMatch && underMatch[1]) {
    const unit = underMatch[2] ?? 'years'
    const untilM = monthsFromToken(underMatch[1], unit)
    return {
      text: working.replace(underMatch[0], ' ').replace(/\s+/g, ' ').trim(),
      ageSpec: {
        kind: 'before_age',
        fromMonths: 0,
        untilMonths: untilM,
        rawLabel: `Under ${formatAgeUnit(untilM)}`
      }
    }
  }

  // 5. "over <N> months?|years? (old)?" / "older than <N>"
  const overRe = new RegExp(
    `\\b(?:over|older\\s+than|after\\s+turning)\\s+(${NUM_PATTERN})(?:\\s+(months?|years?))?(?:\\s+old)?\\b`,
    'i'
  )
  const overMatch = overRe.exec(working)
  if (overMatch && overMatch[1]) {
    const unit = overMatch[2] ?? 'years'
    const fromM = monthsFromToken(overMatch[1], unit)
    return {
      text: working.replace(overMatch[0], ' ').replace(/\s+/g, ' ').trim(),
      ageSpec: {
        kind: 'after_age',
        fromMonths: fromM,
        untilMonths: null,
        rawLabel: `Over ${formatAgeUnit(fromM)}`
      }
    }
  }

  // 6. "at <N> months?|years? old" / "when <subj> was <N> months?|years? old"
  const exactAgeRe = new RegExp(
    `\\b(?:at|at\\s+age|age)\\s+(${NUM_PATTERN})\\s+(months?|years?)(?:\\s+old)?\\b|\\bwas\\s+(${NUM_PATTERN})\\s+(months?|years?)(?:\\s+old)?\\b`,
    'i'
  )
  const exactAgeMatch = exactAgeRe.exec(working)
  if (exactAgeMatch) {
    const numTok = exactAgeMatch[1] ?? exactAgeMatch[3]
    const unitTok = exactAgeMatch[2] ?? exactAgeMatch[4]
    if (numTok && unitTok) {
      const n = parseNumberToken(numTok)
      const isYears = unitTok.toLowerCase().startsWith('year')
      const fromM = n * (isYears ? 12 : 1)
      const untilM = fromM + (isYears ? 12 : 1)
      return {
        text: working.replace(exactAgeMatch[0], ' ').replace(/\s+/g, ' ').trim(),
        ageSpec: {
          kind: 'exact_age',
          fromMonths: fromM,
          untilMonths: untilM,
          rawLabel: isYears
            ? `${n} year${n === 1 ? '' : 's'} old`
            : `${n} month${n === 1 ? '' : 's'} old`
        }
      }
    }
  }

  // 7. "<name>'s first year" / "in his/her/their first year"
  const firstYearRe =
    /(?:'s\s+(?:first|1st)\s+year\b|\b(?:in|during)\s+(?:his|her|their|its|the)\s+(?:first|1st)\s+year\b|\bfirst\s+year\b)/i
  const firstYearMatch = firstYearRe.exec(working)
  if (firstYearMatch) {
    return {
      text: working.replace(firstYearMatch[0], ' ').replace(/\s+/g, ' ').trim(),
      ageSpec: {
        kind: 'first_year',
        fromMonths: 0,
        untilMonths: 12,
        rawLabel: 'First year'
      }
    }
  }

  // 8. "as a puppy" / "when <subj> was a puppy" / "'s puppy (photos|pictures)" / "puppy photos of"
  const puppyPatterns = [
    /\b(?:was\s+a|as\s+a)\s+puppy\b/i,
    /'s\s+puppy(?:\s+(?:photos?|pictures?|pics?|images?|days?|months?))?\b/i,
    /\bpuppy\s+(?:photos?|pictures?|pics?|images?)\s+(?:of|with)\b/i
  ]
  for (const re of puppyPatterns) {
    const m = re.exec(working)
    if (m) {
      return {
        text: working.replace(m[0], ' ').replace(/\s+/g, ' ').trim(),
        ageSpec: {
          kind: 'puppy',
          fromMonths: 0,
          untilMonths: 12,
          requiresSpecies: 'dog',
          rawLabel: 'Puppy'
        }
      }
    }
  }

  // 9. "as a kitten" / "when <subj> was a kitten" / "'s kitten (photos|pictures)"
  const kittenPatterns = [
    /\b(?:was\s+a|as\s+a)\s+kitten\b/i,
    /'s\s+kitten(?:\s+(?:photos?|pictures?|pics?|images?))?\b/i,
    /\bkitten\s+(?:photos?|pictures?|pics?|images?)\s+(?:of|with)\b/i
  ]
  for (const re of kittenPatterns) {
    const m = re.exec(working)
    if (m) {
      return {
        text: working.replace(m[0], ' ').replace(/\s+/g, ' ').trim(),
        ageSpec: {
          kind: 'kitten',
          fromMonths: 0,
          untilMonths: 12,
          requiresSpecies: 'cat',
          rawLabel: 'Kitten'
        }
      }
    }
  }

  return { text: working, ageSpec: null }
}

/**
 * Strips leading "when " wrapper around subject/age phrases like "when Dobby was a puppy".
 */
function stripWhenPrefix(text: string): string {
  return text.replace(/^\s*when\s+/i, '').trim()
}

interface MatchedSpan {
  start: number
  end: number
  raw: string
  role: 'include' | 'exclude'
  matches: TermMatch[]
}

/**
 * Finds non-overlapping identity name, alias, and relationship mentions inside text,
 * preferring longest matching phrases first. Supports "without <name>" exclusions and
 * possessive "<name>'s <relationship>" phrases.
 */
function findIdentitySpans(
  text: string,
  entries: readonly IdentitySearchEntry[]
): {
  spans: MatchedSpan[]
  hasTogetherKeyword: boolean
  unmatchedRelationship: string | null
} {
  const spans: MatchedSpan[] = []
  const occupied: Array<[number, number]> = []

  const overlaps = (s: number, e: number) => occupied.some(([a, b]) => s < b && e > a)

  // Check for possessive relationship "<owner>'s <rel>" (e.g. "Sarah's dog")
  const normPosText = text.normalize('NFKC').replace(/[\u2018\u2019\u201B\u2032]/g, "'")
  const possessiveRelRe =
    /(?<![\p{L}\p{N}'])(\p{L}[\p{L}\p{N}\s'-]{0,40})'s\s+(\p{L}+)(?![\p{L}\p{N}'])/giu
  let pMatch: RegExpExecArray | null
  while ((pMatch = possessiveRelRe.exec(normPosText)) !== null) {
    const ownerRaw = pMatch[1]!.trim()
    const relRaw = normalizeSearchText(pMatch[2]!)
    if (!KNOWN_RELATIONSHIP_NOUNS.has(relRaw)) continue
    const ownerMatches = findMatchingIdentities(entries, ownerRaw, false)
    if (ownerMatches.length === 0) continue
    const ownerIds = new Set(ownerMatches.map((m) => m.entry.row.id))
    const relMatches: TermMatch[] = []
    for (const entry of entries) {
      const hit = entry.relationshipsWithTarget.find(
        (r) => ownerIds.has(r.targetId) && r.normalizedLabel === relRaw
      )
      if (hit) {
        relMatches.push({
          entry,
          matchedVia: 'relationship',
          matchedLabel: `${ownerRaw}'s ${relRaw}`
        })
      }
    }
    if (relMatches.length > 0 && !overlaps(pMatch.index, pMatch.index + pMatch[0].length)) {
      spans.push({
        start: pMatch.index,
        end: pMatch.index + pMatch[0].length,
        raw: pMatch[0],
        role: 'include',
        matches: relMatches
      })
      occupied.push([pMatch.index, pMatch.index + pMatch[0].length])
    }
  }

  // Collect all candidate phrases sorted longest-first
  interface TermCandidate {
    phrase: string
    normPhrase: string
    via: 'name' | 'alias' | 'relationship'
  }
  const uniqueTerms = new Map<string, TermCandidate>()
  for (const entry of entries) {
    for (const t of entry.terms) {
      if (!t.normalized) continue
      const key = t.normalized
      if (!uniqueTerms.has(key)) {
        uniqueTerms.set(key, {
          phrase: t.label,
          normPhrase: t.normalized,
          via: t.via
        })
      }
      if (t.via === 'relationship' && !t.normalized.startsWith('my ')) {
        const myKey = `my ${t.normalized}`
        if (!uniqueTerms.has(myKey)) {
          uniqueTerms.set(myKey, {
            phrase: `my ${t.label}`,
            normPhrase: myKey,
            via: 'relationship'
          })
        }
      }
    }
  }

  // Also allow species fallback phrases ("my dog", "my cat", etc.) if matching visible pets exist
  for (const [noun, species] of Object.entries(SPECIES_FALLBACK_NOUNS)) {
    const key = `my ${noun}`
    if (!uniqueTerms.has(key)) {
      const hasSpeciesPet = entries.some(
        (e) => e.row.kind === 'pet' && e.row.species.toLowerCase() === species
      )
      if (hasSpeciesPet) {
        uniqueTerms.set(key, { phrase: key, normPhrase: key, via: 'relationship' })
      }
    }
  }

  const sortedCandidates = Array.from(uniqueTerms.values()).sort(
    (a, b) => b.normPhrase.length - a.normPhrase.length
  )

  const normText = text.normalize('NFKC').replace(/[\u2018\u2019\u201B\u2032]/g, "'")

  for (const cand of sortedCandidates) {
    // Allow optional trailing possessive "'s" ONLY for age/photo phrases handled separately
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}'])${escapeRegex(cand.normPhrase)}(?:'s)?(?![\\p{L}\\p{N}'])`,
      'giu'
    )
    let match: RegExpExecArray | null
    while ((match = pattern.exec(normText)) !== null) {
      let start = match.index
      const end = start + match[0].length
      if (overlaps(start, end)) continue

      // Check if preceded by "without " -> exclude role
      const prefixBefore = normText.slice(0, start)
      let role: 'include' | 'exclude' = 'include'
      const withoutRe = /\bwithout\s+$/i
      const withoutHit = withoutRe.exec(prefixBefore)
      if (withoutHit) {
        role = 'exclude'
        start = start - withoutHit[0].length
      }

      // Check if preceded by "only " / "just " for solo exclusion (handled by caller too)
      const matchedTerm = match[0].replace(/'s$/i, '').trim()
      const matches = findMatchingIdentities(
        entries,
        matchedTerm,
        cand.normPhrase.startsWith('my ')
      )
      if (matches.length === 0) continue

      spans.push({ start, end, raw: normText.slice(start, end), role, matches })
      occupied.push([start, end])
    }
  }

  spans.sort((a, b) => a.start - b.start)

  const hasTogetherKeyword = /\btogether\b/i.test(normText)

  // Detect unmatched explicit human relationship queries like "my daughter" when no such relationship exists.
  // Leave generic animal phrases like "my dog" to fall through to visual search when no named pet matches.
  let unmatchedRelationship: string | null = null
  if (spans.length === 0) {
    const myRelRe = /\bmy\s+([a-z]+)\b/i
    const m = myRelRe.exec(normText)
    if (m && m[1]) {
      const noun = m[1].toLowerCase()
      if (KNOWN_RELATIONSHIP_NOUNS.has(noun) && !SPECIES_FALLBACK_NOUNS[noun] && noun !== 'pet') {
        unmatchedRelationship = `my ${noun}`
      }
    }
  }

  return { spans, hasTogetherKeyword, unmatchedRelationship }
}

/**
 * Composable natural-language subject extractor that separates people/pet identities,
 * exclusions, age filters, and chronological ordering from remaining visual/place/date text.
 * Supports multiple ambiguous names in one query and never silently merges or invents identities.
 */
export function extractSubjectQueryParts(
  db: DatabaseSync,
  rawQuery: string,
  resolvedSelections?: readonly ResolvedSubjectSelection[]
): ExtractedSubjectQueryParts {
  const empty: ExtractedSubjectQueryParts = {
    subjects: [],
    excludedSubjects: [],
    together: false,
    age: null,
    excludeOtherDogs: false,
    excludeOtherSubjects: false,
    sortOrder: null,
    ambiguousGroups: [],
    remainingText: rawQuery.trim(),
    noSubjectResults: false,
    needsHumanCoverage: false,
    needsPetCoverage: false
  }

  const trimmed = rawQuery.trim()
  if (!trimmed || trimmed.length > 500) return empty

  const entries = loadVisibleNamedIdentities(db)
  if (entries.length === 0) {
    const myRelMatch = /\bmy\s+([a-z]+)\b/i.exec(trimmed)
    if (
      myRelMatch &&
      myRelMatch[1] &&
      KNOWN_RELATIONSHIP_NOUNS.has(myRelMatch[1].toLowerCase()) &&
      !SPECIES_FALLBACK_NOUNS[myRelMatch[1].toLowerCase()] &&
      myRelMatch[1].toLowerCase() !== 'pet'
    ) {
      return {
        ...empty,
        noSubjectResults: true,
        unsupportedNotice: `No person or pet is saved as "${myRelMatch[0].toLowerCase()}" in People & Pets yet. Add that relationship in People & Pets to search by it.`
      }
    }
    return empty
  }

  // First check exact whole-query match (including after stripping conversational lead-ins)
  let working = stripLeadIns(trimmed)
  working = stripWhenPrefix(working)

  const exactMatches = findMatchingIdentities(entries, working, true)
  if (exactMatches.length > 0) {
    if (exactMatches.length === 1) {
      const m = exactMatches[0]!
      const subj = toSubjectFilter(m.entry.row, working, m.matchedVia, 'include')
      const needsHuman = m.entry.row.kind === 'person'
      const needsPet = m.entry.row.kind === 'pet'
      const coverage = getRecognitionCoverageNotice(db, { needsHuman, needsPet })
      return {
        subjects: [subj],
        excludedSubjects: [],
        together: false,
        age: null,
        excludeOtherDogs: false,
        excludeOtherSubjects: false,
        sortOrder: null,
        ambiguousGroups: [],
        remainingText: '',
        subjectNotice: coverage ?? undefined,
        noSubjectResults: false,
        needsHumanCoverage: needsHuman,
        needsPetCoverage: needsPet
      }
    }

    // Multiple exact matches -> check if resolvedSelection applies
    const mentionId = 'm0'
    const resolved = resolvedSelections?.find((s) => s.mentionId === mentionId)
    const picked = resolved
      ? exactMatches.find((m) => m.entry.row.id === resolved.identityId)
      : undefined
    if (picked) {
      const subj = toSubjectFilter(picked.entry.row, working, picked.matchedVia, 'include')
      const needsHuman = picked.entry.row.kind === 'person'
      const needsPet = picked.entry.row.kind === 'pet'
      const coverage = getRecognitionCoverageNotice(db, { needsHuman, needsPet })
      return {
        subjects: [subj],
        excludedSubjects: [],
        together: false,
        age: null,
        excludeOtherDogs: false,
        excludeOtherSubjects: false,
        sortOrder: null,
        ambiguousGroups: [],
        remainingText: '',
        subjectNotice: coverage ?? undefined,
        noSubjectResults: false,
        needsHumanCoverage: needsHuman,
        needsPetCoverage: needsPet
      }
    }

    return {
      ...empty,
      remainingText: '',
      ambiguousGroups: [
        {
          mentionId,
          term: working.slice(0, 120),
          role: 'include',
          candidates: exactMatches.map((m) =>
            toDisambiguationCandidate(m.entry.row, m.matchedVia, m.matchedLabel)
          )
        }
      ],
      subjectNotice: `More than one person or pet matches "${working}". Choose who you mean.`
    }
  }

  // Extract modifiers first (order, dog/solo exclusions, age) so they never get glued to names
  const orderRes = extractSortOrder(working)
  working = orderRes.text

  const exclRes = extractDogAndSoloExclusions(working)
  working = exclRes.text

  const ageRes = extractAgeSpec(working)
  working = ageRes.text

  // Detect "only <name>" / "just <name>" solo intent before stripping
  let soloFromOnly = false
  if (/^\s*(?:only|just)\s+\S/i.test(working)) {
    soloFromOnly = true
    working = working.replace(/^\s*(?:only|just)\s+/i, '').trim()
  }

  // Find identity mentions inside working text
  const { spans, hasTogetherKeyword, unmatchedRelationship } = findIdentitySpans(working, entries)

  // If no identity was matched:
  if (spans.length === 0) {
    if (unmatchedRelationship) {
      return {
        ...empty,
        noSubjectResults: true,
        unsupportedNotice: `No person or pet is saved as "${unmatchedRelationship}" in People & Pets yet. Add that relationship in People & Pets to search by it.`
      }
    }
    return {
      ...empty,
      sortOrder: orderRes.sortOrder,
      remainingText: trimmed
    }
  }

  // Build remaining text by removing matched identity spans and "together"
  let residual = ''
  let cursor = 0
  for (const span of spans) {
    residual += working.slice(cursor, span.start) + ' '
    cursor = span.end
  }
  residual += working.slice(cursor)
  residual = residual.replace(/\btogether\b/gi, ' ')
  residual = cleanupResidual(residual)

  const subjects: InterpretedSubjectFilter[] = []
  const excludedSubjects: InterpretedSubjectFilter[] = []
  const ambiguousGroups: SubjectDisambiguationGroup[] = []
  const resolvedRows: IdentityLookupRow[] = []

  const selectionByMentionId = new Map<string, ResolvedSubjectSelection>()
  for (const sel of resolvedSelections ?? []) {
    selectionByMentionId.set(sel.mentionId, sel)
  }

  spans.forEach((span, idx) => {
    const mentionId = `m${idx}`
    const cleanTerm = span.raw
      .replace(/^without\s+/i, '')
      .replace(/'s$/i, '')
      .trim()
    if (span.matches.length === 1) {
      const m = span.matches[0]!
      const filter = toSubjectFilter(m.entry.row, cleanTerm, m.matchedVia, span.role)
      if (span.role === 'exclude') {
        if (!excludedSubjects.some((s) => s.identityId === filter.identityId)) {
          excludedSubjects.push(filter)
        }
      } else if (!subjects.some((s) => s.identityId === filter.identityId)) {
        subjects.push(filter)
        resolvedRows.push(m.entry.row)
      }
      return
    }

    // Multiple matches for this mention
    const selection = selectionByMentionId.get(mentionId)
    const picked = selection
      ? span.matches.find((m) => m.entry.row.id === selection.identityId)
      : undefined
    if (picked) {
      const filter = toSubjectFilter(picked.entry.row, cleanTerm, picked.matchedVia, span.role)
      if (span.role === 'exclude') {
        if (!excludedSubjects.some((s) => s.identityId === filter.identityId)) {
          excludedSubjects.push(filter)
        }
      } else if (!subjects.some((s) => s.identityId === filter.identityId)) {
        subjects.push(filter)
        resolvedRows.push(picked.entry.row)
      }
    } else {
      ambiguousGroups.push({
        mentionId,
        term: cleanTerm.slice(0, 120),
        role: span.role,
        candidates: span.matches.map((m) =>
          toDisambiguationCandidate(m.entry.row, m.matchedVia, m.matchedLabel)
        )
      })
    }
  })

  const together = hasTogetherKeyword && subjects.length >= 2
  const excludeOtherDogs = exclRes.excludeOtherDogs
  const excludeOtherSubjects =
    exclRes.excludeOtherSubjects ||
    (soloFromOnly && subjects.length > 0 && excludedSubjects.length === 0)

  const needsHumanCoverage = resolvedRows.some((r) => r.kind === 'person')
  const needsPetCoverage =
    excludeOtherDogs || excludeOtherSubjects || resolvedRows.some((r) => r.kind === 'pet')

  const notes: string[] = []
  let ageFilter: InterpretedAgeFilter | null = null
  let noSubjectResults = false

  // If ambiguous mentions remain, preserve all resolved conditions without running coverage counts
  if (ambiguousGroups.length > 0) {
    const termsList = ambiguousGroups.map((g) => `"${g.term}"`).join(' and ')
    return {
      subjects,
      excludedSubjects,
      together,
      age: null,
      excludeOtherDogs,
      excludeOtherSubjects,
      sortOrder: orderRes.sortOrder,
      ambiguousGroups,
      remainingText: residual,
      subjectNotice: `More than one person or pet matches ${termsList}. Choose who you mean.`,
      noSubjectResults: true,
      needsHumanCoverage,
      needsPetCoverage
    }
  }

  // Validate age constraint if present
  if (ageRes.ageSpec) {
    const spec = ageRes.ageSpec
    if (subjects.length !== 1) {
      return {
        subjects,
        excludedSubjects,
        together,
        age: null,
        excludeOtherDogs,
        excludeOtherSubjects,
        sortOrder: orderRes.sortOrder,
        ambiguousGroups: [],
        remainingText: residual,
        subjectNotice: 'Search for one person or pet at a time when filtering by age.',
        noSubjectResults: true,
        needsHumanCoverage,
        needsPetCoverage
      }
    }
    const row = resolvedRows[0]!
    if (spec.requiresSpecies && row.species.toLowerCase() !== spec.requiresSpecies) {
      return {
        subjects,
        excludedSubjects,
        together,
        age: null,
        excludeOtherDogs,
        excludeOtherSubjects,
        sortOrder: orderRes.sortOrder,
        ambiguousGroups: [],
        remainingText: residual,
        subjectNotice:
          spec.requiresSpecies === 'dog'
            ? 'Use a dog’s name for a puppy search.'
            : 'Use a cat’s name for a kitten search.',
        noSubjectResults: true,
        needsHumanCoverage,
        needsPetCoverage
      }
    }
    if (
      row.birth_precision !== 'exact' ||
      typeof row.birth_date_iso !== 'string' ||
      !isValidIsoDate(row.birth_date_iso)
    ) {
      return {
        subjects,
        excludedSubjects,
        together,
        age: null,
        excludeOtherDogs,
        excludeOtherSubjects,
        sortOrder: orderRes.sortOrder,
        ambiguousGroups: [],
        remainingText: residual,
        subjectNotice: 'Add an exact birthday in People & Pets to search by age.',
        noSubjectResults: true,
        needsHumanCoverage,
        needsPetCoverage
      }
    }

    const fromM = spec.fromMonths
    const untilM = spec.untilMonths
    if (
      (fromM !== null && (fromM < 0 || fromM > 2400)) ||
      (untilM !== null && (untilM < 0 || untilM > 2400)) ||
      (fromM !== null && untilM !== null && untilM <= fromM)
    ) {
      return {
        subjects,
        excludedSubjects,
        together,
        age: null,
        excludeOtherDogs,
        excludeOtherSubjects,
        sortOrder: orderRes.sortOrder,
        ambiguousGroups: [],
        remainingText: residual,
        subjectNotice: 'Enter a younger age first, for example 6 months to 1 year.',
        noSubjectResults: true,
        needsHumanCoverage,
        needsPetCoverage
      }
    }

    ageFilter = {
      label: spec.rawLabel,
      from: fromM !== null ? addMonths(row.birth_date_iso, fromM) : null,
      until: untilM !== null ? addMonths(row.birth_date_iso, untilM) : null,
      subjectId: row.id,
      isPuppy: spec.kind === 'puppy' ? true : undefined,
      kind: spec.kind
    }

    notes.push(
      spec.kind === 'puppy'
        ? 'Puppy means under one year old. Only photos with an exact date are shown.'
        : spec.kind === 'kitten'
          ? 'Kitten means under one year old. Only photos with an exact date are shown.'
          : 'Only photos with an exact date are shown, up to but excluding the older age.'
    )
  }

  if (orderRes.sortOrder) {
    notes.push(
      orderRes.sortOrder === 'asc'
        ? 'Oldest first. Undated photos appear last.'
        : 'Newest first. Undated photos appear last.'
    )
  }

  if (excludeOtherDogs) {
    notes.push('Only photos with no other detected dogs are shown. Recognition can miss dogs.')
  } else if (excludeOtherSubjects) {
    notes.push(
      'Only photos with no other detected people or pets are shown. Recognition can miss someone.'
    )
  }

  if (subjects.length === 0 && excludedSubjects.length > 0 && residual.trim().length === 0) {
    noSubjectResults = true
  }

  if (!noSubjectResults) {
    const coverageNotice = getRecognitionCoverageNotice(db, {
      needsHuman: needsHumanCoverage,
      needsPet: needsPetCoverage
    })
    if (coverageNotice) notes.push(coverageNotice)
  }

  return {
    subjects,
    excludedSubjects,
    together,
    age: ageFilter,
    excludeOtherDogs,
    excludeOtherSubjects,
    sortOrder: orderRes.sortOrder,
    ambiguousGroups: [],
    remainingText: residual,
    subjectNotice: notes.length ? notes.join(' ').slice(0, 500) : undefined,
    noSubjectResults,
    needsHumanCoverage,
    needsPetCoverage
  }
}

/**
 * Backward-compatible exact subject-only resolver used by PHOTOS_GET_PAGE
 * and legacy callers.
 */
export function resolveSubjectSearch(db: DatabaseSync, query: string): SubjectSearch | null {
  const parts = extractSubjectQueryParts(db, query)
  if (parts.ambiguousGroups.length > 0) {
    return {
      subjectIds: [],
      noSubjectResults: true,
      subjectNotice:
        'More than one person or pet matches. Search with a unique name or alias from People & Pets.'
    }
  }
  if (parts.noSubjectResults && parts.subjects.length === 0) {
    return {
      subjectIds: [],
      noSubjectResults: true,
      subjectNotice: parts.subjectNotice ?? parts.unsupportedNotice
    }
  }
  if (parts.subjects.length === 0) return null
  // Legacy resolveSubjectSearch only matches queries fully consumed by subjects + modifiers
  if (parts.remainingText.length > 0) return null

  const result: SubjectSearch = {
    subjectIds: parts.subjects.map((s) => s.identityId)
  }
  if (parts.excludedSubjects.length > 0) {
    result.excludeSubjectIds = parts.excludedSubjects.map((s) => s.identityId)
  }
  if (parts.noSubjectResults) {
    result.noSubjectResults = true
  }
  if (parts.sortOrder) {
    result.subjectOrder = parts.sortOrder
  }
  if (parts.excludeOtherDogs) {
    result.excludeOtherDogs = true
  }
  if (parts.excludeOtherSubjects) {
    result.excludeOtherSubjects = true
  }
  if (parts.age) {
    result.subjectAge = { from: parts.age.from, until: parts.age.until }
  }
  if (parts.subjectNotice) {
    result.subjectNotice = parts.subjectNotice
  }
  return result
}
