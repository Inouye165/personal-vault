/**
 * Personal Vault — Shared Identity Observation Currentness Policy (Batch 2 Closeout: A1)
 *
 * Centralizes strict fail-closed binding checks for `identity_observations`:
 * - Hash-bound observations are current ONLY when `content_sha256` matches the
 *   file's active `hash_observations.sha256`.
 * - Pre-hash observation-bound rows are current ONLY when `content_sha256 IS NULL`
 *   AND `discovery_observation_id` is non-null and matches the current discovery observation.
 * - Legacy dual-NULL rows (both `content_sha256 IS NULL` and `discovery_observation_id IS NULL`)
 *   ALWAYS fail closed so stale identities never leak across file replacements.
 */

export function currentIdentityObservationSql(
  obsAlias: string,
  hashAlias: string,
  discoveryAlias: string
): string {
  return `((${obsAlias}.content_sha256 IS NOT NULL AND ${hashAlias}.sha256 IS NOT NULL AND ${obsAlias}.content_sha256 = ${hashAlias}.sha256) OR (${hashAlias}.sha256 IS NULL AND ${obsAlias}.discovery_observation_id IS NOT NULL AND ${obsAlias}.discovery_observation_id = ${discoveryAlias}.id))`
}

export const CURRENT_IDENTITY_OBSERVATION_IO_SQL = currentIdentityObservationSql('io', 'ho', 'obs')

export const CURRENT_IDENTITY_OBSERVATION_O_SQL = currentIdentityObservationSql('o', 'h', 'd')

export const LEGACY_OBSERVATION_RECONFIRM_NOTE =
  'Legacy observation requires re-confirmation after file change'
