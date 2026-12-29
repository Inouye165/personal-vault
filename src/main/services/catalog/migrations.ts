/**
 * Personal Vault — Catalog Schema Migrations (Stage 2C)
 *
 * Implements transactional, versioned database schema migrations.
 * Guarantees that reopening existing catalogs is safe and idempotent,
 * accounts for both v1 schema layouts (baa82e6 and 25a1b4f),
 * and fails safely without database modifications if an unsupported future version is met.
 */

import type { DatabaseSync } from 'node:sqlite'
import { MigrationError, UnsupportedSchemaVersionError } from './errors'

export const CURRENT_SCHEMA_VERSION = 35

export interface Migration {
  readonly version: number
  readonly name: string
  readonly up: (db: DatabaseSync) => void
}

interface ColumnInfo {
  readonly cid: number
  readonly name: string
  readonly type: string
  readonly notnull: number
  readonly dflt_value: unknown
  readonly pk: number
}

function getTableNames(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table';").all() as Array<{
    name: string
  }>
  return rows.map((r) => r.name)
}

function getTableColumns(db: DatabaseSync, tableName: string): string[] {
  const rows = db.prepare(`PRAGMA table_info('${tableName}');`).all() as unknown as ColumnInfo[]
  return rows.map((r) => r.name)
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_catalog_schema',
    up: (db: DatabaseSync) => {
      // Original Stage 2C baa82e6 layout
      db.exec(`
        CREATE TABLE IF NOT EXISTS sources (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          root_path TEXT NOT NULL,
          normalized_root_path TEXT NOT NULL UNIQUE,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS file_locations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
          original_path TEXT NOT NULL,
          normalized_path TEXT NOT NULL UNIQUE,
          file_name TEXT NOT NULL,
          extension TEXT NOT NULL,
          category TEXT NOT NULL CHECK (category IN ('photo', 'document')),
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          filesystem_birthtime_ms NUMERIC,
          filesystem_mtime_ms NUMERIC,
          inferred_capture_time_ms INTEGER,
          first_discovered_at_ms INTEGER NOT NULL,
          last_seen_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_file_locations_source ON file_locations(source_id);
        CREATE INDEX IF NOT EXISTS idx_file_locations_category ON file_locations(category);
        CREATE INDEX IF NOT EXISTS idx_file_locations_normalized_path ON file_locations(normalized_path);

        CREATE TABLE IF NOT EXISTS hash_observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms NUMERIC,
          hashed_at_ms INTEGER NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
        );

        CREATE INDEX IF NOT EXISTS idx_hash_obs_file_active ON hash_observations(file_location_id, is_active);
        CREATE INDEX IF NOT EXISTS idx_hash_obs_sha256 ON hash_observations(sha256);
      `)
    }
  },
  {
    version: 2,
    name: 'discovery_observations_and_strict_hashes',
    up: (db: DatabaseSync) => {
      const tables = getTableNames(db)
      if (
        !tables.includes('sources') ||
        !tables.includes('file_locations') ||
        !tables.includes('hash_observations')
      ) {
        throw new Error('Required tables (sources, file_locations, hash_observations) are missing')
      }

      const fileLocCols = getTableColumns(db, 'file_locations')
      const hashObsCols = getTableColumns(db, 'hash_observations')

      // Case A: Revised 25a1b4f layout (already has discovery_observations)
      if (tables.includes('discovery_observations')) {
        const discCols = getTableColumns(db, 'discovery_observations')
        const isValidDisc =
          discCols.includes('file_location_id') &&
          discCols.includes('byte_size') &&
          discCols.includes('is_current')
        const isValidHash = hashObsCols.includes('discovery_observation_id')
        const isValidFile =
          fileLocCols.includes('original_path') && fileLocCols.includes('category')

        if (!isValidDisc || !isValidHash || !isValidFile) {
          throw new Error(
            'Unrecognized schema layout: discovery_observations exists but table structure is invalid'
          )
        }
        // Already adheres to the revised layout; schema migration 2 bookkeeping is sufficient.
        return
      }

      // Case B: Original baa82e6 layout (inline facts in file_locations, hash tied to file_location)
      const isBaa82e6File =
        fileLocCols.includes('byte_size') &&
        fileLocCols.includes('first_discovered_at_ms') &&
        fileLocCols.includes('last_seen_at_ms')
      const isBaa82e6Hash =
        hashObsCols.includes('file_location_id') &&
        !hashObsCols.includes('discovery_observation_id')

      if (!isBaa82e6File || !isBaa82e6Hash) {
        throw new Error('Unrecognized version 1 schema structure: cannot migrate to version 2')
      }

      // 1. Create discovery_observations table
      db.exec(`
        CREATE TABLE discovery_observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          filesystem_birthtime_ms NUMERIC,
          filesystem_mtime_ms NUMERIC,
          inferred_capture_time_ms INTEGER,
          observed_at_ms INTEGER NOT NULL,
          last_seen_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );
      `)

      // 2. Populate discovery_observations with historical facts from file_locations
      db.exec(`
        INSERT INTO discovery_observations (
          id, file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
          inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
        )
        SELECT
          id, id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
          inferred_capture_time_ms, first_discovered_at_ms, last_seen_at_ms, 1
        FROM file_locations;

        CREATE INDEX idx_disc_obs_file ON discovery_observations(file_location_id);
        CREATE UNIQUE INDEX idx_disc_obs_current ON discovery_observations(file_location_id) WHERE is_current = 1;
      `)

      // 3. Rebuild hash_observations to reference discovery_observations
      db.exec(`
        CREATE TABLE hash_observations_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms NUMERIC,
          hashed_at_ms INTEGER NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
        );

        INSERT INTO hash_observations_new (
          id, file_location_id, discovery_observation_id, sha256,
          observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active
        )
        SELECT
          h.id, h.file_location_id, d.id, h.sha256,
          h.observed_byte_size, h.observed_mtime_ms, h.hashed_at_ms, h.is_active
        FROM hash_observations h
        JOIN discovery_observations d ON d.file_location_id = h.file_location_id AND d.is_current = 1;

        DROP TABLE hash_observations;
        ALTER TABLE hash_observations_new RENAME TO hash_observations;

        CREATE INDEX idx_hash_obs_file ON hash_observations(file_location_id);
        CREATE INDEX idx_hash_obs_disc ON hash_observations(discovery_observation_id);
        CREATE INDEX idx_hash_obs_sha256 ON hash_observations(sha256);
        CREATE UNIQUE INDEX idx_hash_obs_current ON hash_observations(discovery_observation_id) WHERE is_active = 1;
      `)

      // 4. Rebuild file_locations to remove obsolete inline observation columns and enforce original_path UNIQUE
      db.exec(`
        CREATE TABLE file_locations_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
          original_path TEXT NOT NULL UNIQUE,
          normalized_path TEXT NOT NULL,
          file_name TEXT NOT NULL,
          extension TEXT NOT NULL,
          category TEXT NOT NULL CHECK (category IN ('photo', 'document')),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        INSERT INTO file_locations_new (
          id, source_id, original_path, normalized_path, file_name, extension, category,
          created_at_ms, updated_at_ms
        )
        SELECT
          id, source_id, original_path, normalized_path, file_name, extension, category,
          first_discovered_at_ms, last_seen_at_ms
        FROM file_locations;

        DROP TABLE file_locations;
        ALTER TABLE file_locations_new RENAME TO file_locations;

        CREATE INDEX idx_file_locations_source ON file_locations(source_id);
        CREATE INDEX idx_file_locations_category ON file_locations(category);
        CREATE INDEX idx_file_locations_normalized_path ON file_locations(normalized_path);
      `)
    }
  },
  {
    version: 3,
    name: 'scan_jobs_and_checkpoints',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS scan_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'cancelled', 'interrupted', 'failed', 'completed')),
          roots_json TEXT NOT NULL,
          phase TEXT NOT NULL CHECK (phase IN ('discovery', 'hashing', 'completed')),
          discovered_count INTEGER NOT NULL DEFAULT 0 CHECK (discovered_count >= 0),
          hashed_count INTEGER NOT NULL DEFAULT 0 CHECK (hashed_count >= 0),
          total_files_to_hash INTEGER NOT NULL DEFAULT 0 CHECK (total_files_to_hash >= 0),
          total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
          hashed_bytes INTEGER NOT NULL DEFAULT 0 CHECK (hashed_bytes >= 0),
          skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
          error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
          error_message TEXT,
          is_dismissed INTEGER NOT NULL DEFAULT 0,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          started_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_scan_jobs_status ON scan_jobs(status);
        CREATE INDEX IF NOT EXISTS idx_scan_jobs_created ON scan_jobs(created_at_ms DESC);

        CREATE TABLE IF NOT EXISTS scan_job_errors (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id INTEGER NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
          path TEXT NOT NULL,
          code TEXT NOT NULL,
          message TEXT NOT NULL,
          phase TEXT NOT NULL CHECK (phase IN ('discovery', 'hashing')),
          occurred_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_scan_job_errors_job ON scan_job_errors(job_id);
      `)
    }
  },
  {
    version: 4,
    name: 'scan_job_files_and_dismissal',
    up: (db: DatabaseSync) => {
      const jobCols = getTableColumns(db, 'scan_jobs')
      if (!jobCols.includes('is_dismissed')) {
        db.exec('ALTER TABLE scan_jobs ADD COLUMN is_dismissed INTEGER NOT NULL DEFAULT 0;')
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS scan_job_files (
          job_id INTEGER NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          PRIMARY KEY (job_id, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_scan_job_files_location ON scan_job_files(file_location_id);
      `)
    }
  },
  {
    version: 5,
    name: 'duplicate_reviews',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS duplicate_reviews (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          status TEXT NOT NULL CHECK (status IN ('unreviewed', 'reviewed')),
          preferred_location_id INTEGER REFERENCES file_locations(id) ON DELETE SET NULL,
          group_signature TEXT NOT NULL,
          reviewed_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          UNIQUE(sha256, byte_size)
        );

        CREATE INDEX IF NOT EXISTS idx_duplicate_reviews_hash_size ON duplicate_reviews(sha256, byte_size);
        CREATE INDEX IF NOT EXISTS idx_duplicate_reviews_preferred ON duplicate_reviews(preferred_location_id);
      `)
    }
  },
  {
    version: 6,
    name: 'vault_copies_and_imports',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS vaults (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vault_id TEXT NOT NULL UNIQUE,
          vault_path TEXT NOT NULL,
          normalized_vault_path TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
        );

        CREATE TABLE IF NOT EXISTS vault_copies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          relative_path TEXT NOT NULL,
          manifest_relative_path TEXT NOT NULL,
          verified_at_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          UNIQUE(vault_id, sha256, byte_size)
        );

        CREATE INDEX IF NOT EXISTS idx_vault_copies_lookup ON vault_copies(vault_id, sha256, byte_size);

        CREATE TABLE IF NOT EXISTS vault_imports (
          id TEXT PRIMARY KEY,
          vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'cancelled', 'interrupted', 'failed', 'completed')),
          total_files INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          copied_files INTEGER NOT NULL DEFAULT 0,
          copied_bytes INTEGER NOT NULL DEFAULT 0,
          verified_files INTEGER NOT NULL DEFAULT 0,
          failed_files INTEGER NOT NULL DEFAULT 0,
          started_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          error_message TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_vault_imports_status ON vault_imports(status);

        CREATE TABLE IF NOT EXISTS vault_import_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          import_id TEXT NOT NULL REFERENCES vault_imports(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          hash_observation_id INTEGER REFERENCES hash_observations(id) ON DELETE SET NULL,
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          vault_copy_id INTEGER REFERENCES vault_copies(id) ON DELETE SET NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'copying', 'verifying', 'completed', 'failed', 'cancelled', 'skipped')),
          error_code TEXT,
          error_message TEXT,
          started_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_vault_import_items_lookup ON vault_import_items(import_id, file_location_id);
      `)
    }
  },
  {
    version: 7,
    name: 'photo_annotations_and_collections',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_annotations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
          rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
          flag TEXT NOT NULL DEFAULT 'none' CHECK (flag IN ('none', 'pick', 'reject')),
          version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_annotations_unique_current
          ON photo_annotations(file_location_id) WHERE is_current = 1;
        CREATE INDEX IF NOT EXISTS idx_photo_annotations_current_rating
          ON photo_annotations(is_current, rating);
        CREATE INDEX IF NOT EXISTS idx_photo_annotations_current_flag
          ON photo_annotations(is_current, flag);
        CREATE INDEX IF NOT EXISTS idx_photo_annotations_location_discovery
          ON photo_annotations(file_location_id, discovery_observation_id);

        CREATE TABLE IF NOT EXISTS collections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL UNIQUE,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_collections_name ON collections(name);

        CREATE TABLE IF NOT EXISTS collection_memberships (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_collection_memberships_unique_current
          ON collection_memberships(collection_id, file_location_id) WHERE is_current = 1;
        CREATE INDEX IF NOT EXISTS idx_collection_memberships_location
          ON collection_memberships(file_location_id, is_current);
        CREATE INDEX IF NOT EXISTS idx_collection_memberships_collection
          ON collection_memberships(collection_id, is_current);

        CREATE TABLE IF NOT EXISTS journal_operations (
          op_id TEXT PRIMARY KEY,
          entry_seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('committed', 'aborted')),
          applied_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS journal_checkpoints (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          last_applied_seq INTEGER NOT NULL DEFAULT 0,
          last_op_id TEXT,
          updated_at_ms INTEGER NOT NULL
        );
      `)
    }
  },
  {
    version: 8,
    name: 'perceptual_hashes_and_similarity',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_perceptual_hashes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT NOT NULL,
          content_revision TEXT NOT NULL,
          algorithm_version TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          bucket_0 INTEGER NOT NULL,
          bucket_1 INTEGER NOT NULL,
          bucket_2 INTEGER NOT NULL,
          bucket_3 INTEGER NOT NULL,
          width INTEGER,
          height INTEGER,
          created_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE INDEX IF NOT EXISTS idx_photo_phash_loc_curr
          ON photo_perceptual_hashes(file_location_id, algorithm_version, is_current);
        CREATE INDEX IF NOT EXISTS idx_photo_phash_sha256
          ON photo_perceptual_hashes(content_sha256, algorithm_version, is_current);
        CREATE INDEX IF NOT EXISTS idx_photo_phash_b0
          ON photo_perceptual_hashes(bucket_0, is_current);
        CREATE INDEX IF NOT EXISTS idx_photo_phash_b1
          ON photo_perceptual_hashes(bucket_1, is_current);
        CREATE INDEX IF NOT EXISTS idx_photo_phash_b2
          ON photo_perceptual_hashes(bucket_2, is_current);
        CREATE INDEX IF NOT EXISTS idx_photo_phash_b3
          ON photo_perceptual_hashes(bucket_3, is_current);

        CREATE TABLE IF NOT EXISTS similarity_decisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id_a INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          file_location_id_b INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          content_revision_a TEXT NOT NULL,
          content_revision_b TEXT NOT NULL,
          decision TEXT NOT NULL CHECK (decision IN ('edited_version', 'similar_scene', 'unrelated')),
          version INTEGER NOT NULL DEFAULT 1,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
          CHECK (file_location_id_a < file_location_id_b)
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sim_decision_pair_curr
          ON similarity_decisions(file_location_id_a, file_location_id_b) WHERE is_current = 1;

        CREATE TABLE IF NOT EXISTS similarity_jobs (
          job_id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'paused', 'cancelled', 'interrupted', 'completed', 'failed')),
          algorithm_version TEXT NOT NULL,
          total_photos INTEGER NOT NULL DEFAULT 0,
          processed_photos INTEGER NOT NULL DEFAULT 0,
          error_photos INTEGER NOT NULL DEFAULT 0,
          unsupported_photos INTEGER NOT NULL DEFAULT 0,
          candidate_pairs_found INTEGER NOT NULL DEFAULT 0,
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER
        );

        CREATE TABLE IF NOT EXISTS similarity_job_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES similarity_jobs(job_id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'skipped', 'error', 'unsupported')),
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sim_job_items_job_status
          ON similarity_job_items(job_id, status);

        CREATE TABLE IF NOT EXISTS similarity_candidate_pairs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES similarity_jobs(job_id) ON DELETE CASCADE,
          file_location_id_a INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          file_location_id_b INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          distance INTEGER NOT NULL CHECK (distance >= 0 AND distance <= 64),
          similarity_score REAL NOT NULL CHECK (similarity_score >= 0.0 AND similarity_score <= 1.0),
          algorithm_version TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          CHECK (file_location_id_a < file_location_id_b)
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sim_candidates_unique
          ON similarity_candidate_pairs(job_id, file_location_id_a, file_location_id_b);
        CREATE INDEX IF NOT EXISTS idx_sim_candidates_pair
          ON similarity_candidate_pairs(file_location_id_a, file_location_id_b);
      `)
    }
  },
  {
    version: 9,
    name: 'semantic_embeddings_and_index_jobs',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_semantic_embeddings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_id INTEGER,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
          content_revision TEXT NOT NULL,
          source_path TEXT NOT NULL,
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms REAL NOT NULL,
          model_id TEXT NOT NULL,
          model_commit TEXT NOT NULL,
          model_manifest_sha256 TEXT NOT NULL CHECK (length(model_manifest_sha256) = 64),
          preprocessing_version TEXT NOT NULL,
          embedding_dimensions INTEGER NOT NULL CHECK (embedding_dimensions = 512),
          embedding_blob BLOB NOT NULL CHECK (length(embedding_blob) = 2048),
          width INTEGER,
          height INTEGER,
          created_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_semantic_emb_unique_current
          ON photo_semantic_embeddings(file_location_id, model_id, preprocessing_version)
          WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_semantic_emb_sha256_reuse
          ON photo_semantic_embeddings(
            content_sha256,
            observed_byte_size,
            model_id,
            model_commit,
            model_manifest_sha256,
            preprocessing_version,
            is_current
          );

        CREATE INDEX IF NOT EXISTS idx_semantic_emb_coverage
          ON photo_semantic_embeddings(
            model_id,
            model_commit,
            model_manifest_sha256,
            preprocessing_version,
            is_current
          );

        CREATE TABLE IF NOT EXISTS semantic_index_jobs (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (
            status IN ('idle', 'running', 'paused', 'completed', 'cancelled', 'interrupted', 'failed')
          ),
          model_id TEXT NOT NULL,
          model_commit TEXT NOT NULL,
          model_manifest_sha256 TEXT NOT NULL CHECK (length(model_manifest_sha256) = 64),
          preprocessing_version TEXT NOT NULL,
          total_photos INTEGER NOT NULL DEFAULT 0 CHECK (total_photos >= 0),
          processed_photos INTEGER NOT NULL DEFAULT 0 CHECK (processed_photos >= 0),
          reused_photos INTEGER NOT NULL DEFAULT 0 CHECK (reused_photos >= 0),
          unsupported_photos INTEGER NOT NULL DEFAULT 0 CHECK (unsupported_photos >= 0),
          failed_photos INTEGER NOT NULL DEFAULT 0 CHECK (failed_photos >= 0),
          pending_photos INTEGER NOT NULL DEFAULT 0 CHECK (pending_photos >= 0),
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS semantic_index_job_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES semantic_index_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          original_path TEXT NOT NULL,
          discovery_observation_id INTEGER NOT NULL,
          expected_byte_size INTEGER NOT NULL,
          expected_mtime_ms REAL NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (
            status IN ('pending', 'completed', 'reused', 'unsupported', 'failed', 'skipped')
          ),
          error_code TEXT,
          error_message TEXT,
          updated_at_ms INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_semantic_job_items_job_status
          ON semantic_index_job_items(job_id, status, id);
      `)
    }
  },
  {
    version: 10,
    name: 'photo_technical_metadata_and_jobs',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_technical_metadata (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          parser_recipe_version TEXT NOT NULL,
          extraction_status TEXT NOT NULL CHECK (
            extraction_status IN ('extracted', 'no_metadata', 'unsupported', 'failed', 'stale')
          ),
          content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
          content_revision TEXT NOT NULL,
          observed_byte_size INTEGER CHECK (observed_byte_size IS NULL OR observed_byte_size >= 0),
          observed_mtime_ms REAL,
          recorded_extension TEXT NOT NULL,
          detected_format TEXT,
          extension_format_mismatch INTEGER NOT NULL DEFAULT 0 CHECK (extension_format_mismatch IN (0, 1)),

          encoded_width_px INTEGER CHECK (encoded_width_px IS NULL OR encoded_width_px > 0),
          encoded_height_px INTEGER CHECK (encoded_height_px IS NULL OR encoded_height_px > 0),
          exif_orientation INTEGER CHECK (
            exif_orientation IS NULL OR (exif_orientation >= 1 AND exif_orientation <= 8)
          ),
          display_width_px INTEGER CHECK (display_width_px IS NULL OR display_width_px > 0),
          display_height_px INTEGER CHECK (display_height_px IS NULL OR display_height_px > 0),

          capture_date_source_tag TEXT CHECK (
            capture_date_source_tag IS NULL OR capture_date_source_tag IN ('DateTimeOriginal', 'DateTimeDigitized')
          ),
          raw_capture_date_text TEXT,
          capture_subseconds TEXT,
          capture_offset_minutes INTEGER CHECK (
            capture_offset_minutes IS NULL OR (capture_offset_minutes >= -840 AND capture_offset_minutes <= 840)
          ),
          capture_offset_text TEXT,
          capture_timezone_status TEXT NOT NULL DEFAULT 'unknown' CHECK (
            capture_timezone_status IN ('offset_present', 'local_wall_clock_unknown_tz', 'invalid_offset', 'unknown')
          ),
          capture_calendar_date TEXT,
          capture_local_iso TEXT,
          capture_utc_epoch_ms INTEGER,
          capture_date_parse_error TEXT,
          capture_date_conflict TEXT,

          camera_make_raw TEXT,
          camera_model_raw TEXT,
          camera_display TEXT,
          camera_normalized TEXT,
          lens_make_raw TEXT,
          lens_model_raw TEXT,
          lens_display TEXT,
          lens_normalized TEXT,

          raw_metadata_json TEXT,
          error_code TEXT,
          error_message TEXT,
          created_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_tech_meta_unique_current
          ON photo_technical_metadata(file_location_id, parser_recipe_version)
          WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_location_history
          ON photo_technical_metadata(file_location_id, is_current, id DESC);

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_capture_date
          ON photo_technical_metadata(
            parser_recipe_version,
            is_current,
            extraction_status,
            capture_calendar_date
          );

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_camera
          ON photo_technical_metadata(
            parser_recipe_version,
            is_current,
            extraction_status,
            camera_normalized,
            camera_display
          );

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_lens
          ON photo_technical_metadata(
            parser_recipe_version,
            is_current,
            extraction_status,
            lens_normalized,
            lens_display
          );

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_dimensions
          ON photo_technical_metadata(
            parser_recipe_version,
            is_current,
            extraction_status,
            display_width_px,
            display_height_px
          );

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_format
          ON photo_technical_metadata(parser_recipe_version, is_current, detected_format);

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_sha_reuse
          ON photo_technical_metadata(
            content_sha256,
            observed_byte_size,
            parser_recipe_version,
            extraction_status,
            id DESC
          );

        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_size_reuse
          ON photo_technical_metadata(
            observed_byte_size,
            parser_recipe_version,
            extraction_status
          );

        CREATE INDEX IF NOT EXISTS idx_file_locations_cat_ext
          ON file_locations(category, extension, id);

        CREATE TABLE IF NOT EXISTS photo_metadata_jobs (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (
            status IN ('idle', 'running', 'paused', 'completed', 'cancelled', 'interrupted', 'failed')
          ),
          parser_recipe_version TEXT NOT NULL,
          total_photos INTEGER NOT NULL DEFAULT 0 CHECK (total_photos >= 0),
          processed_photos INTEGER NOT NULL DEFAULT 0 CHECK (processed_photos >= 0),
          extracted_photos INTEGER NOT NULL DEFAULT 0 CHECK (extracted_photos >= 0),
          absent_metadata_photos INTEGER NOT NULL DEFAULT 0 CHECK (absent_metadata_photos >= 0),
          reused_photos INTEGER NOT NULL DEFAULT 0 CHECK (reused_photos >= 0),
          unsupported_photos INTEGER NOT NULL DEFAULT 0 CHECK (unsupported_photos >= 0),
          failed_photos INTEGER NOT NULL DEFAULT 0 CHECK (failed_photos >= 0),
          pending_photos INTEGER NOT NULL DEFAULT 0 CHECK (pending_photos >= 0),
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS photo_metadata_job_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES photo_metadata_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          original_path TEXT NOT NULL,
          recorded_extension TEXT NOT NULL,
          discovery_observation_id INTEGER NOT NULL,
          expected_byte_size INTEGER NOT NULL,
          expected_mtime_ms REAL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (
            status IN ('pending', 'extracted', 'no_metadata', 'reused', 'unsupported', 'failed', 'skipped')
          ),
          error_code TEXT,
          error_message TEXT,
          updated_at_ms INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_photo_meta_job_items_job_status
          ON photo_metadata_job_items(job_id, status, id);
      `)
    }
  },
  {
    version: 11,
    name: 'recover_unsupported_heic_metadata',
    up(db) {
      db.exec(`
        UPDATE photo_technical_metadata
        SET extraction_status = 'stale',
            is_current = 0
        WHERE is_current = 1
          AND extraction_status = 'unsupported'
          AND error_code = 'UNSUPPORTED_HEIC_CONTAINER';
      `)
    }
  },
  {
    version: 12,
    name: 'document_extractions_and_jobs',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS document_extractions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms NUMERIC,
          content_revision TEXT NOT NULL,
          recipe_version TEXT NOT NULL,
          extraction_status TEXT NOT NULL CHECK (
            extraction_status IN (
              'extracted',
              'no_text_ocr_required',
              'password_protected',
              'unsupported',
              'corrupt_or_failed',
              'truncated'
            )
          ),
          status_detail TEXT,
          extracted_text TEXT,
          extracted_char_count INTEGER NOT NULL DEFAULT 0 CHECK (extracted_char_count >= 0),
          page_count INTEGER,
          truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
          truncation_reason TEXT,
          detected_encoding TEXT,
          extracted_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_doc_ext_file_current
          ON document_extractions(file_location_id)
          WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_doc_ext_sha_recipe
          ON document_extractions(content_sha256, recipe_version);

        CREATE INDEX IF NOT EXISTS idx_doc_ext_status
          ON document_extractions(extraction_status, is_current);

        CREATE TABLE IF NOT EXISTS document_extraction_jobs (
          id TEXT PRIMARY KEY,
          scope_kind TEXT NOT NULL CHECK (scope_kind IN ('selected', 'filtered', 'all')),
          status TEXT NOT NULL CHECK (
            status IN ('running', 'paused', 'cancelled', 'interrupted', 'completed', 'failed')
          ),
          recipe_version TEXT NOT NULL,
          force_reextract INTEGER NOT NULL DEFAULT 0 CHECK (force_reextract IN (0, 1)),
          snapshot_complete INTEGER NOT NULL DEFAULT 1 CHECK (snapshot_complete IN (0, 1)),
          total_documents INTEGER NOT NULL DEFAULT 0,
          processed_documents INTEGER NOT NULL DEFAULT 0,
          extracted_documents INTEGER NOT NULL DEFAULT 0,
          no_text_documents INTEGER NOT NULL DEFAULT 0,
          password_protected_documents INTEGER NOT NULL DEFAULT 0,
          unsupported_documents INTEGER NOT NULL DEFAULT 0,
          failed_documents INTEGER NOT NULL DEFAULT 0,
          truncated_documents INTEGER NOT NULL DEFAULT 0,
          reused_documents INTEGER NOT NULL DEFAULT 0,
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS document_extraction_job_items (
          job_id TEXT NOT NULL REFERENCES document_extraction_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_revision TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN (
              'pending',
              'extracted',
              'no_text_ocr_required',
              'password_protected',
              'unsupported',
              'corrupt_or_failed',
              'truncated',
              'reused',
              'skipped_stale'
            )
          ),
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (job_id, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_ext_job_items_status
          ON document_extraction_job_items(job_id, status, file_location_id);
      `)
    }
  },
  {
    version: 13,
    name: 'document_ocr_persistence_and_jobs',
    up: (db: DatabaseSync) => {
      const extCols = getTableColumns(db, 'document_extractions')
      if (extCols.length > 0 && !extCols.includes('ocr_candidate_page_count')) {
        db.exec('ALTER TABLE document_extractions ADD COLUMN ocr_candidate_page_count INTEGER;')
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS document_ocr_extractions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms NUMERIC,
          content_revision TEXT NOT NULL,
          recipe_version TEXT NOT NULL,
          ocr_model_id TEXT NOT NULL,
          ocr_model_manifest_sha256 TEXT NOT NULL CHECK (length(ocr_model_manifest_sha256) = 64),
          ocr_language TEXT NOT NULL,
          extraction_method TEXT NOT NULL CHECK (
            extraction_method IN (
              'ocr_image_tesseract',
              'ocr_pdf_tesseract',
              'ocr_hybrid_pdf',
              'native_pdf_passthrough',
              'none'
            )
          ),
          ocr_status TEXT NOT NULL CHECK (
            ocr_status IN (
              'extracted',
              'ocr_no_text',
              'password_protected',
              'unsupported',
              'corrupt_or_failed',
              'truncated'
            )
          ),
          status_detail TEXT,
          extracted_text TEXT,
          extracted_char_count INTEGER NOT NULL DEFAULT 0 CHECK (extracted_char_count >= 0),
          page_count INTEGER,
          ocr_page_count INTEGER NOT NULL DEFAULT 0 CHECK (ocr_page_count >= 0),
          native_only_page_count INTEGER NOT NULL DEFAULT 0 CHECK (native_only_page_count >= 0),
          skipped_blank_page_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_blank_page_count >= 0),
          mean_confidence REAL,
          truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
          truncation_reason TEXT,
          extracted_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_doc_ocr_ext_file_current
          ON document_ocr_extractions(file_location_id)
          WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_doc_ocr_ext_reuse
          ON document_ocr_extractions(
            content_sha256,
            recipe_version,
            ocr_model_id,
            ocr_model_manifest_sha256,
            ocr_language
          )
          WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_doc_ocr_ext_status
          ON document_ocr_extractions(ocr_status, is_current);

        CREATE TABLE IF NOT EXISTS document_ocr_jobs (
          id TEXT PRIMARY KEY NOT NULL,
          scope_kind TEXT NOT NULL CHECK (scope_kind IN ('selected', 'ocr_needed', 'filtered', 'all')),
          status TEXT NOT NULL CHECK (
            status IN ('running', 'paused', 'cancelled', 'interrupted', 'completed', 'failed')
          ),
          recipe_version TEXT NOT NULL,
          ocr_model_id TEXT NOT NULL,
          ocr_model_manifest_sha256 TEXT NOT NULL,
          ocr_language TEXT NOT NULL,
          force_reocr INTEGER NOT NULL DEFAULT 0 CHECK (force_reocr IN (0, 1)),
          snapshot_complete INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_complete IN (0, 1)),
          total_items INTEGER NOT NULL DEFAULT 0,
          processed_items INTEGER NOT NULL DEFAULT 0,
          extracted_items INTEGER NOT NULL DEFAULT 0,
          no_text_items INTEGER NOT NULL DEFAULT 0,
          password_protected_items INTEGER NOT NULL DEFAULT 0,
          unsupported_items INTEGER NOT NULL DEFAULT 0,
          failed_items INTEGER NOT NULL DEFAULT 0,
          truncated_items INTEGER NOT NULL DEFAULT 0,
          reused_items INTEGER NOT NULL DEFAULT 0,
          skipped_stale_items INTEGER NOT NULL DEFAULT 0,
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS document_ocr_job_items (
          job_id TEXT NOT NULL REFERENCES document_ocr_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_revision TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN (
              'pending',
              'extracted',
              'ocr_no_text',
              'password_protected',
              'unsupported',
              'corrupt_or_failed',
              'truncated',
              'reused',
              'skipped_stale'
            )
          ),
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (job_id, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_ocr_job_items_status
          ON document_ocr_job_items(job_id, status, file_location_id);
      `)
    }
  },
  {
    version: 14,
    name: 'document_semantic_search_index',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS document_semantic_tracks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          text_source_kind TEXT NOT NULL CHECK (text_source_kind IN ('native', 'ocr')),
          discovery_observation_id INTEGER NOT NULL,
          content_sha256 TEXT NOT NULL,
          observed_byte_size INTEGER NOT NULL,
          observed_mtime_ms INTEGER,
          content_revision TEXT NOT NULL,
          source_extraction_id INTEGER NOT NULL,
          source_recipe_version TEXT NOT NULL,
          source_ocr_model_id TEXT,
          source_ocr_model_manifest_sha256 TEXT,
          source_ocr_language TEXT,
          normalized_text_sha256 TEXT NOT NULL,
          doc_model_id TEXT NOT NULL,
          doc_model_commit TEXT NOT NULL,
          doc_model_manifest_sha256 TEXT NOT NULL,
          chunking_recipe_version TEXT NOT NULL,
          max_content_tokens_per_chunk INTEGER NOT NULL,
          overlap_tokens INTEGER NOT NULL,
          max_chunks_per_document INTEGER NOT NULL,
          max_text_chars_for_indexing INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('indexed', 'truncated', 'empty_text', 'failed')),
          normalized_char_count INTEGER NOT NULL DEFAULT 0,
          indexed_char_count INTEGER NOT NULL DEFAULT 0,
          coverage_ratio REAL NOT NULL DEFAULT 1,
          truncated INTEGER NOT NULL DEFAULT 0,
          truncation_reason TEXT,
          total_token_count INTEGER NOT NULL DEFAULT 0,
          unique_indexed_token_count INTEGER NOT NULL DEFAULT 0,
          emitted_chunk_token_sum INTEGER NOT NULL DEFAULT 0,
          chunk_count INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          is_current INTEGER NOT NULL DEFAULT 1,
          indexed_at_ms INTEGER NOT NULL,
          UNIQUE(file_location_id, text_source_kind)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_semantic_tracks_lookup
          ON document_semantic_tracks(is_current, file_location_id, text_source_kind);

        CREATE INDEX IF NOT EXISTS idx_doc_semantic_tracks_reuse
          ON document_semantic_tracks(
            normalized_text_sha256,
            doc_model_manifest_sha256,
            chunking_recipe_version,
            is_current
          );

        CREATE TABLE IF NOT EXISTS document_semantic_chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          track_id INTEGER NOT NULL REFERENCES document_semantic_tracks(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          text_source_kind TEXT NOT NULL CHECK (text_source_kind IN ('native', 'ocr')),
          discovery_observation_id INTEGER NOT NULL,
          content_sha256 TEXT NOT NULL,
          observed_byte_size INTEGER NOT NULL,
          observed_mtime_ms INTEGER,
          content_revision TEXT NOT NULL,
          source_extraction_id INTEGER NOT NULL,
          source_recipe_version TEXT NOT NULL,
          source_ocr_model_id TEXT,
          source_ocr_model_manifest_sha256 TEXT,
          source_ocr_language TEXT,
          normalized_text_sha256 TEXT NOT NULL,
          doc_model_id TEXT NOT NULL,
          doc_model_commit TEXT NOT NULL,
          doc_model_manifest_sha256 TEXT NOT NULL,
          chunking_recipe_version TEXT NOT NULL,
          max_content_tokens_per_chunk INTEGER NOT NULL,
          overlap_tokens INTEGER NOT NULL,
          max_chunks_per_document INTEGER NOT NULL,
          max_text_chars_for_indexing INTEGER NOT NULL,
          chunk_index INTEGER NOT NULL,
          char_offset_start INTEGER NOT NULL,
          char_offset_end INTEGER NOT NULL,
          content_token_count INTEGER NOT NULL,
          vector_dimensions INTEGER NOT NULL,
          embedding_vector BLOB NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1,
          created_at_ms INTEGER NOT NULL,
          UNIQUE(file_location_id, text_source_kind, chunk_index)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_semantic_chunks_rank_stream
          ON document_semantic_chunks(
            is_current,
            doc_model_manifest_sha256,
            chunking_recipe_version,
            file_location_id,
            id
          );

        CREATE INDEX IF NOT EXISTS idx_doc_semantic_chunks_track
          ON document_semantic_chunks(track_id, chunk_index);

        CREATE TABLE IF NOT EXISTS document_semantic_jobs (
          id TEXT PRIMARY KEY,
          scope_kind TEXT NOT NULL CHECK (scope_kind IN ('selected', 'unindexed_or_stale', 'filtered', 'all')),
          status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'completed', 'cancelled', 'interrupted', 'failed')),
          doc_model_id TEXT NOT NULL,
          doc_model_commit TEXT NOT NULL,
          doc_model_manifest_sha256 TEXT NOT NULL,
          chunking_recipe_version TEXT NOT NULL,
          filter_extension TEXT,
          filter_filename_query TEXT,
          force_reindex INTEGER NOT NULL DEFAULT 0,
          snapshot_complete INTEGER NOT NULL DEFAULT 0,
          total_items INTEGER NOT NULL DEFAULT 0,
          processed_items INTEGER NOT NULL DEFAULT 0,
          indexed_items INTEGER NOT NULL DEFAULT 0,
          truncated_items INTEGER NOT NULL DEFAULT 0,
          empty_text_items INTEGER NOT NULL DEFAULT 0,
          failed_items INTEGER NOT NULL DEFAULT 0,
          reused_items INTEGER NOT NULL DEFAULT 0,
          skipped_stale_items INTEGER NOT NULL DEFAULT 0,
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS document_semantic_job_items (
          job_id TEXT NOT NULL REFERENCES document_semantic_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          text_source_kind TEXT NOT NULL CHECK (text_source_kind IN ('native', 'ocr')),
          source_extraction_id INTEGER NOT NULL,
          discovery_observation_id INTEGER NOT NULL,
          content_revision TEXT NOT NULL,
          normalized_text_sha256 TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN (
              'pending',
              'indexed',
              'truncated',
              'empty_text',
              'failed',
              'reused',
              'skipped_stale'
            )
          ),
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (job_id, file_location_id, text_source_kind)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_semantic_job_items_status
          ON document_semantic_job_items(job_id, status, file_location_id, text_source_kind);
      `)
    }
  },
  {
    version: 15,
    name: 'document_classifications_and_overrides',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS document_classifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_sha256 TEXT NOT NULL,
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms REAL,
          content_revision TEXT NOT NULL,
          source_root_path TEXT NOT NULL,
          relative_path TEXT NOT NULL,
          native_extraction_id INTEGER,
          native_recipe_version TEXT,
          ocr_extraction_id INTEGER,
          ocr_recipe_version TEXT,
          ocr_model_id TEXT,
          ocr_model_manifest_sha256 TEXT,
          ocr_language TEXT,
          text_source_kind TEXT NOT NULL CHECK (text_source_kind IN ('native', 'ocr', 'none')),
          normalized_input_sha256 TEXT NOT NULL CHECK (length(normalized_input_sha256) = 64),
          classifier_kind TEXT NOT NULL,
          rule_version TEXT NOT NULL,
          purpose_status TEXT NOT NULL CHECK (purpose_status IN ('classified', 'other', 'unknown')),
          origin_status TEXT NOT NULL CHECK (origin_status IN ('classified', 'unknown')),
          confidence_band TEXT NOT NULL CHECK (confidence_band IN ('high', 'medium', 'low')),
          uncertainty_reason TEXT,
          uncertainty_reasons_json TEXT NOT NULL,
          total_normalized_chars INTEGER NOT NULL DEFAULT 0,
          inspected_head_chars INTEGER NOT NULL DEFAULT 0,
          inspected_tail_chars INTEGER NOT NULL DEFAULT 0,
          omitted_chars INTEGER NOT NULL DEFAULT 0,
          upstream_truncated INTEGER NOT NULL DEFAULT 0 CHECK (upstream_truncated IN (0, 1)),
          unclosed_fence_at_eof INTEGER NOT NULL DEFAULT 0 CHECK (unclosed_fence_at_eof IN (0, 1)),
          is_clutter_candidate INTEGER NOT NULL DEFAULT 0 CHECK (is_clutter_candidate IN (0, 1)),
          has_personal_veto INTEGER NOT NULL DEFAULT 0 CHECK (has_personal_veto IN (0, 1)),
          evidence_json TEXT NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
          created_at_ms INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_doc_classifications_current
          ON document_classifications(file_location_id)
          WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_doc_classifications_clutter
          ON document_classifications(is_current, is_clutter_candidate, rule_version, file_location_id);

        CREATE TABLE IF NOT EXISTS document_classification_labels (
          classification_id INTEGER NOT NULL REFERENCES document_classifications(id) ON DELETE CASCADE,
          axis TEXT NOT NULL CHECK (axis IN ('purpose', 'origin')),
          label TEXT NOT NULL,
          PRIMARY KEY (classification_id, axis, label)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_classification_labels_axis_label
          ON document_classification_labels(axis, label, classification_id);

        CREATE TABLE IF NOT EXISTS document_classification_overrides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_sha256 TEXT NOT NULL,
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms REAL,
          content_revision TEXT NOT NULL,
          purpose_labels_json TEXT,
          origin_labels_json TEXT,
          clutter_override TEXT NOT NULL DEFAULT 'inherit' CHECK (
            clutter_override IN ('inherit', 'force_keep', 'force_clutter')
          ),
          override_version INTEGER NOT NULL DEFAULT 1 CHECK (override_version >= 1),
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_doc_classification_overrides_current
          ON document_classification_overrides(file_location_id)
          WHERE is_current = 1;

        CREATE TABLE IF NOT EXISTS document_classification_jobs (
          id TEXT PRIMARY KEY,
          scope_kind TEXT NOT NULL CHECK (
            scope_kind IN ('selected', 'unclassified_or_stale', 'filtered', 'all')
          ),
          status TEXT NOT NULL CHECK (
            status IN ('running', 'paused', 'completed', 'cancelled', 'interrupted', 'failed')
          ),
          rule_version TEXT NOT NULL,
          filter_extension TEXT,
          filter_filename_query TEXT,
          force_reclassify INTEGER NOT NULL DEFAULT 0 CHECK (force_reclassify IN (0, 1)),
          snapshot_complete INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_complete IN (0, 1)),
          total_items INTEGER NOT NULL DEFAULT 0 CHECK (total_items >= 0),
          processed_items INTEGER NOT NULL DEFAULT 0 CHECK (processed_items >= 0),
          classified_items INTEGER NOT NULL DEFAULT 0 CHECK (classified_items >= 0),
          other_items INTEGER NOT NULL DEFAULT 0 CHECK (other_items >= 0),
          unknown_items INTEGER NOT NULL DEFAULT 0 CHECK (unknown_items >= 0),
          clutter_items INTEGER NOT NULL DEFAULT 0 CHECK (clutter_items >= 0),
          reused_items INTEGER NOT NULL DEFAULT 0 CHECK (reused_items >= 0),
          skipped_stale_items INTEGER NOT NULL DEFAULT 0 CHECK (skipped_stale_items >= 0),
          failed_items INTEGER NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS document_classification_job_items (
          job_id TEXT NOT NULL REFERENCES document_classification_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_revision TEXT NOT NULL,
          native_extraction_id INTEGER,
          ocr_extraction_id INTEGER,
          normalized_input_sha256 TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'classified', 'other', 'unknown', 'reused', 'skipped_stale', 'failed')
          ),
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (job_id, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_doc_classify_job_items_status
          ON document_classification_job_items(job_id, status, file_location_id);
      `)
    }
  },
  {
    version: 16,
    name: 'export_jobs_and_items',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS export_jobs (
          id TEXT PRIMARY KEY,
          bundle_dir TEXT NOT NULL,
          bundle_folder_name TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'completed', 'cancelled', 'interrupted', 'failed')
          ),
          include_original_paths INTEGER NOT NULL DEFAULT 0 CHECK (include_original_paths IN (0, 1)),
          include_extracted_text INTEGER NOT NULL DEFAULT 0 CHECK (include_extracted_text IN (0, 1)),
          manifest_published INTEGER NOT NULL DEFAULT 0 CHECK (manifest_published IN (0, 1)),
          bundle_verified INTEGER NOT NULL DEFAULT 0 CHECK (bundle_verified IN (0, 1)),
          total_items INTEGER NOT NULL DEFAULT 0 CHECK (total_items >= 0),
          exported_items INTEGER NOT NULL DEFAULT 0 CHECK (exported_items >= 0),
          failed_items INTEGER NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
          cancelled_items INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_items >= 0),
          vault_integrity_warnings INTEGER NOT NULL DEFAULT 0 CHECK (vault_integrity_warnings >= 0),
          error_code TEXT,
          error_message TEXT,
          incomplete_reasons_json TEXT,
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_export_jobs_started
          ON export_jobs(started_at_ms DESC, id DESC);

        CREATE INDEX IF NOT EXISTS idx_export_jobs_status
          ON export_jobs(status, started_at_ms DESC);

        CREATE TABLE IF NOT EXISTS export_job_items (
          job_id TEXT NOT NULL REFERENCES export_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          hash_observation_id INTEGER NOT NULL,
          category TEXT NOT NULL CHECK (category IN ('photo', 'document')),
          original_file_name TEXT NOT NULL,
          expected_sha256 TEXT NOT NULL CHECK (length(expected_sha256) = 64),
          expected_byte_size INTEGER NOT NULL CHECK (expected_byte_size >= 0),
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'completed', 'failed', 'cancelled', 'interrupted')
          ),
          exported_file_name TEXT,
          sidecar_file_name TEXT,
          byte_source_used TEXT CHECK (
            byte_source_used IS NULL OR
            byte_source_used IN ('vault_copy', 'source_file', 'source_fallback_after_vault_warning')
          ),
          vault_integrity_warning TEXT CHECK (
            vault_integrity_warning IS NULL OR
            vault_integrity_warning IN ('vault_copy_missing', 'vault_copy_hash_mismatch')
          ),
          error_code TEXT,
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (job_id, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_export_job_items_status
          ON export_job_items(job_id, status, file_location_id);
      `)
    }
  },
  {
    version: 17,
    name: 'backup_persistence_tables',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_destinations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('local_fs', 'google_drive', 'drive_for_desktop')),
          target_path TEXT,
          max_bytes_per_second INTEGER CHECK (
            max_bytes_per_second IS NULL OR max_bytes_per_second >= 65536
          ),
          daily_budget_bytes INTEGER CHECK (
            daily_budget_bytes IS NULL OR daily_budget_bytes >= 16777216
          ),
          encryption_mode TEXT NOT NULL DEFAULT 'none' CHECK (
            encryption_mode IN ('none', 'aes-256-gcm-v1')
          ),
          repository_id TEXT,
          is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
          last_verified_snapshot_id TEXT,
          last_verified_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_backup_destinations_enabled
          ON backup_destinations(is_enabled, updated_at_ms DESC);

        CREATE TABLE IF NOT EXISTS backup_jobs (
          id TEXT PRIMARY KEY,
          destination_id TEXT NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
          snapshot_id TEXT NOT NULL,
          repository_id TEXT,
          status TEXT NOT NULL CHECK (
            status IN (
              'queued_destination_unavailable',
              'capturing',
              'running',
              'paused',
              'interrupted',
              'completed',
              'cancelled',
              'failed',
              'abandoned'
            )
          ),
          pause_reason TEXT CHECK (
            pause_reason IS NULL OR
            pause_reason IN (
              'destination_unavailable',
              'user_paused',
              'daily_budget_exhausted',
              'provider_quota',
              'metered_network'
            )
          ),
          staging_dir TEXT,
          verification_scope TEXT CHECK (
            verification_scope IS NULL OR
            verification_scope IN ('full_readback', 'incremental_new_chunks_verified')
          ),
          total_object_count INTEGER NOT NULL DEFAULT 0 CHECK (total_object_count >= 0),
          completed_object_count INTEGER NOT NULL DEFAULT 0 CHECK (completed_object_count >= 0),
          written_chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (written_chunk_count >= 0),
          reused_chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (reused_chunk_count >= 0),
          total_logical_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_logical_bytes >= 0),
          total_stored_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_stored_bytes >= 0),
          transferred_bytes INTEGER NOT NULL DEFAULT 0 CHECK (transferred_bytes >= 0),
          manifest_sha256 TEXT,
          abandoned_from_job_id TEXT,
          error_code TEXT,
          error_message TEXT,
          created_at_ms INTEGER NOT NULL,
          started_at_ms INTEGER,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_backup_jobs_dest_created
          ON backup_jobs(destination_id, created_at_ms DESC, id DESC);

        CREATE INDEX IF NOT EXISTS idx_backup_jobs_status
          ON backup_jobs(status, updated_at_ms DESC);

        CREATE INDEX IF NOT EXISTS idx_backup_jobs_snapshot
          ON backup_jobs(destination_id, snapshot_id);

        CREATE TABLE IF NOT EXISTS backup_job_units (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES backup_jobs(id) ON DELETE CASCADE,
          unit_kind TEXT NOT NULL CHECK (unit_kind IN ('chunk', 'manifest', 'complete_marker')),
          object_id TEXT NOT NULL,
          plaintext_sha256 TEXT,
          plaintext_byte_size INTEGER NOT NULL DEFAULT 0 CHECK (plaintext_byte_size >= 0),
          stored_byte_size INTEGER NOT NULL DEFAULT 0 CHECK (stored_byte_size >= 0),
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'in_progress', 'verified', 'reused', 'failed', 'cancelled')
          ),
          retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
          resume_session_uri TEXT,
          uploaded_offset_bytes INTEGER NOT NULL DEFAULT 0 CHECK (uploaded_offset_bytes >= 0),
          updated_at_ms INTEGER NOT NULL,
          UNIQUE (job_id, unit_kind, object_id)
        );

        CREATE INDEX IF NOT EXISTS idx_backup_job_units_job_status
          ON backup_job_units(job_id, status);

        CREATE TABLE IF NOT EXISTS backup_destination_objects (
          destination_id TEXT NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
          object_id TEXT NOT NULL,
          stored_byte_size INTEGER NOT NULL CHECK (stored_byte_size >= 0),
          plaintext_sha256 TEXT,
          verified_at_ms INTEGER NOT NULL,
          last_snapshot_id TEXT,
          PRIMARY KEY (destination_id, object_id)
        );

        CREATE TABLE IF NOT EXISTS backup_bandwidth_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          destination_id TEXT NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
          job_id TEXT REFERENCES backup_jobs(id) ON DELETE SET NULL,
          unit_id INTEGER REFERENCES backup_job_units(id) ON DELETE SET NULL,
          bytes_reserved INTEGER NOT NULL CHECK (bytes_reserved >= 0),
          recorded_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_backup_bandwidth_ledger_dest_time
          ON backup_bandwidth_ledger(destination_id, recorded_at_ms DESC);
      `)
    }
  },
  {
    version: 18,
    name: 'catalog_recovery_source_and_readonly_vault',
    up: (db: DatabaseSync) => {
      const vaultCols = getTableColumns(db, 'vaults')
      if (!vaultCols.includes('is_read_only')) {
        db.exec(
          'ALTER TABLE vaults ADD COLUMN is_read_only INTEGER NOT NULL DEFAULT 0 CHECK (is_read_only IN (0, 1));'
        )
      }

      const sourceCols = getTableColumns(db, 'sources')
      if (!sourceCols.includes('source_kind')) {
        db.exec(
          "ALTER TABLE sources ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'user' CHECK (source_kind IN ('user', 'recovery_manifest'));"
        )
      }
    }
  },
  {
    version: 19,
    name: 'backup_drive_upload_state',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_drive_upload_state (
          destination_id TEXT NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
          resource_key TEXT NOT NULL,
          pregenerated_file_id TEXT NOT NULL,
          session_uri TEXT,
          content_sha256 TEXT,
          byte_size INTEGER,
          job_id TEXT REFERENCES backup_jobs(id) ON DELETE SET NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (destination_id, resource_key)
        );
      `)
    }
  },
  {
    version: 20,
    name: 'photo_metadata_v2_gps_and_user_search_entities',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE photo_technical_metadata_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          parser_recipe_version TEXT NOT NULL,
          extraction_status TEXT NOT NULL CHECK (
            extraction_status IN ('extracted', 'no_metadata', 'unsupported', 'failed', 'unavailable', 'stale')
          ),
          content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
          content_revision TEXT NOT NULL,
          observed_byte_size INTEGER CHECK (observed_byte_size IS NULL OR observed_byte_size >= 0),
          observed_mtime_ms REAL,
          recorded_extension TEXT NOT NULL,
          detected_format TEXT,
          extension_format_mismatch INTEGER NOT NULL DEFAULT 0 CHECK (extension_format_mismatch IN (0, 1)),

          encoded_width_px INTEGER CHECK (encoded_width_px IS NULL OR encoded_width_px > 0),
          encoded_height_px INTEGER CHECK (encoded_height_px IS NULL OR encoded_height_px > 0),
          exif_orientation INTEGER CHECK (
            exif_orientation IS NULL OR (exif_orientation >= 1 AND exif_orientation <= 8)
          ),
          display_width_px INTEGER CHECK (display_width_px IS NULL OR display_width_px > 0),
          display_height_px INTEGER CHECK (display_height_px IS NULL OR display_height_px > 0),

          capture_date_source_tag TEXT CHECK (
            capture_date_source_tag IS NULL OR capture_date_source_tag IN ('DateTimeOriginal', 'DateTimeDigitized')
          ),
          raw_capture_date_text TEXT,
          capture_subseconds TEXT,
          capture_offset_minutes INTEGER CHECK (
            capture_offset_minutes IS NULL OR (capture_offset_minutes >= -840 AND capture_offset_minutes <= 840)
          ),
          capture_offset_text TEXT,
          capture_timezone_status TEXT NOT NULL DEFAULT 'unknown' CHECK (
            capture_timezone_status IN ('offset_present', 'local_wall_clock_unknown_tz', 'invalid_offset', 'unknown')
          ),
          capture_calendar_date TEXT,
          capture_year INTEGER,
          capture_month INTEGER CHECK (capture_month IS NULL OR (capture_month >= 1 AND capture_month <= 12)),
          capture_day INTEGER CHECK (capture_day IS NULL OR (capture_day >= 1 AND capture_day <= 31)),
          capture_local_iso TEXT,
          capture_utc_epoch_ms INTEGER,
          capture_date_parse_error TEXT,
          capture_date_conflict TEXT,

          gps_status TEXT NOT NULL DEFAULT 'absent' CHECK (
            gps_status IN ('present', 'absent', 'invalid')
          ),
          gps_latitude REAL CHECK (gps_latitude IS NULL OR (gps_latitude >= -90 AND gps_latitude <= 90)),
          gps_longitude REAL CHECK (gps_longitude IS NULL OR (gps_longitude >= -180 AND gps_longitude <= 180)),
          gps_altitude_m REAL,
          gps_parse_error TEXT,

          camera_make_raw TEXT,
          camera_model_raw TEXT,
          camera_display TEXT,
          camera_normalized TEXT,
          lens_make_raw TEXT,
          lens_model_raw TEXT,
          lens_display TEXT,
          lens_normalized TEXT,

          unknown_tag_count INTEGER NOT NULL DEFAULT 0 CHECK (unknown_tag_count >= 0),
          parser_limits_note TEXT,
          raw_metadata_json TEXT,
          error_code TEXT,
          error_message TEXT,
          created_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        INSERT INTO photo_technical_metadata_v2 (
          id, file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
          content_sha256, content_revision, observed_byte_size, observed_mtime_ms,
          recorded_extension, detected_format, extension_format_mismatch,
          encoded_width_px, encoded_height_px, exif_orientation, display_width_px, display_height_px,
          capture_date_source_tag, raw_capture_date_text, capture_subseconds,
          capture_offset_minutes, capture_offset_text, capture_timezone_status,
          capture_calendar_date, capture_year, capture_month, capture_day,
          capture_local_iso, capture_utc_epoch_ms, capture_date_parse_error, capture_date_conflict,
          gps_status, gps_latitude, gps_longitude, gps_altitude_m, gps_parse_error,
          camera_make_raw, camera_model_raw, camera_display, camera_normalized,
          lens_make_raw, lens_model_raw, lens_display, lens_normalized,
          unknown_tag_count, parser_limits_note, raw_metadata_json, error_code, error_message, created_at_ms, is_current
        )
        SELECT
          id, file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
          content_sha256, content_revision, observed_byte_size, observed_mtime_ms,
          recorded_extension, detected_format, extension_format_mismatch,
          encoded_width_px, encoded_height_px, exif_orientation, display_width_px, display_height_px,
          capture_date_source_tag, raw_capture_date_text, capture_subseconds,
          capture_offset_minutes, capture_offset_text, capture_timezone_status,
          capture_calendar_date,
          CASE WHEN capture_calendar_date IS NOT NULL AND length(capture_calendar_date) = 10 THEN CAST(substr(capture_calendar_date, 1, 4) AS INTEGER) ELSE NULL END,
          CASE WHEN capture_calendar_date IS NOT NULL AND length(capture_calendar_date) = 10 THEN CAST(substr(capture_calendar_date, 6, 2) AS INTEGER) ELSE NULL END,
          CASE WHEN capture_calendar_date IS NOT NULL AND length(capture_calendar_date) = 10 THEN CAST(substr(capture_calendar_date, 9, 2) AS INTEGER) ELSE NULL END,
          capture_local_iso, capture_utc_epoch_ms, capture_date_parse_error, capture_date_conflict,
          'absent', NULL, NULL, NULL, NULL,
          camera_make_raw, camera_model_raw, camera_display, camera_normalized,
          lens_make_raw, lens_model_raw, lens_display, lens_normalized,
          0, NULL, raw_metadata_json, error_code, error_message, created_at_ms, is_current
        FROM photo_technical_metadata;

        DROP TABLE photo_technical_metadata;
        ALTER TABLE photo_technical_metadata_v2 RENAME TO photo_technical_metadata;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_tech_meta_unique_current
          ON photo_technical_metadata(file_location_id, parser_recipe_version)
          WHERE is_current = 1;
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_location_history
          ON photo_technical_metadata(file_location_id, is_current, id DESC);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_capture_date
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, capture_calendar_date);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_year
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, capture_year);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_month_day
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, capture_month, capture_day);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_gps
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, gps_status, gps_latitude, gps_longitude);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_camera
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, camera_normalized, camera_display);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_lens
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, lens_normalized, lens_display);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_dimensions
          ON photo_technical_metadata(parser_recipe_version, is_current, extraction_status, display_width_px, display_height_px);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_format
          ON photo_technical_metadata(parser_recipe_version, is_current, detected_format);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_sha_reuse
          ON photo_technical_metadata(content_sha256, observed_byte_size, parser_recipe_version, extraction_status, id DESC);
        CREATE INDEX IF NOT EXISTS idx_photo_tech_meta_size_reuse
          ON photo_technical_metadata(observed_byte_size, parser_recipe_version, extraction_status);

        CREATE TABLE photo_metadata_jobs_v2 (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (
            status IN ('idle', 'running', 'paused', 'completed', 'cancelled', 'interrupted', 'failed')
          ),
          parser_recipe_version TEXT NOT NULL,
          total_photos INTEGER NOT NULL DEFAULT 0 CHECK (total_photos >= 0),
          processed_photos INTEGER NOT NULL DEFAULT 0 CHECK (processed_photos >= 0),
          extracted_photos INTEGER NOT NULL DEFAULT 0 CHECK (extracted_photos >= 0),
          absent_metadata_photos INTEGER NOT NULL DEFAULT 0 CHECK (absent_metadata_photos >= 0),
          reused_photos INTEGER NOT NULL DEFAULT 0 CHECK (reused_photos >= 0),
          unsupported_photos INTEGER NOT NULL DEFAULT 0 CHECK (unsupported_photos >= 0),
          failed_photos INTEGER NOT NULL DEFAULT 0 CHECK (failed_photos >= 0),
          unavailable_photos INTEGER NOT NULL DEFAULT 0 CHECK (unavailable_photos >= 0),
          pending_photos INTEGER NOT NULL DEFAULT 0 CHECK (pending_photos >= 0),
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER,
          last_error TEXT
        );

        INSERT INTO photo_metadata_jobs_v2 (
          id, status, parser_recipe_version, total_photos, processed_photos, extracted_photos,
          absent_metadata_photos, reused_photos, unsupported_photos, failed_photos, unavailable_photos,
          pending_photos, started_at_ms, updated_at_ms, completed_at_ms, last_error
        )
        SELECT
          id, status, parser_recipe_version, total_photos, processed_photos, extracted_photos,
          absent_metadata_photos, reused_photos, unsupported_photos, failed_photos, 0,
          pending_photos, started_at_ms, updated_at_ms, completed_at_ms, last_error
        FROM photo_metadata_jobs;

        DROP TABLE photo_metadata_jobs;
        ALTER TABLE photo_metadata_jobs_v2 RENAME TO photo_metadata_jobs;

        CREATE TABLE photo_metadata_job_items_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES photo_metadata_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          original_path TEXT NOT NULL,
          recorded_extension TEXT NOT NULL,
          discovery_observation_id INTEGER NOT NULL,
          expected_byte_size INTEGER NOT NULL,
          expected_mtime_ms REAL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (
            status IN ('pending', 'extracted', 'no_metadata', 'reused', 'unsupported', 'failed', 'unavailable', 'skipped')
          ),
          error_code TEXT,
          error_message TEXT,
          updated_at_ms INTEGER
        );

        INSERT INTO photo_metadata_job_items_v2 (
          id, job_id, file_location_id, original_path, recorded_extension,
          discovery_observation_id, expected_byte_size, expected_mtime_ms,
          status, error_code, error_message, updated_at_ms
        )
        SELECT
          id, job_id, file_location_id, original_path, recorded_extension,
          discovery_observation_id, expected_byte_size, expected_mtime_ms,
          status, error_code, error_message, updated_at_ms
        FROM photo_metadata_job_items;

        DROP TABLE photo_metadata_job_items;
        ALTER TABLE photo_metadata_job_items_v2 RENAME TO photo_metadata_job_items;

        CREATE INDEX IF NOT EXISTS idx_photo_meta_job_items_job_status
          ON photo_metadata_job_items(job_id, status, id);

        CREATE TABLE IF NOT EXISTS saved_places (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL UNIQUE,
          min_lat REAL NOT NULL CHECK (min_lat >= -90 AND min_lat <= 90),
          max_lat REAL NOT NULL CHECK (max_lat >= -90 AND max_lat <= 90),
          min_lon REAL NOT NULL CHECK (min_lon >= -180 AND min_lon <= 180),
          max_lon REAL NOT NULL CHECK (max_lon >= -180 AND max_lon <= 180),
          center_lat REAL NOT NULL CHECK (center_lat >= -90 AND center_lat <= 90),
          center_lon REAL NOT NULL CHECK (center_lon >= -180 AND center_lon <= 180),
          radius_km REAL CHECK (radius_km IS NULL OR radius_km > 0),
          notes TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          CHECK (min_lat <= max_lat)
        );

        CREATE TABLE IF NOT EXISTS photo_user_places (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL UNIQUE REFERENCES file_locations(id) ON DELETE CASCADE,
          place_id INTEGER REFERENCES saved_places(id) ON DELETE SET NULL,
          place_label TEXT NOT NULL,
          normalized_label TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_photo_user_places_place
          ON photo_user_places(place_id, file_location_id);
        CREATE INDEX IF NOT EXISTS idx_photo_user_places_label
          ON photo_user_places(normalized_label, file_location_id);

        CREATE TABLE IF NOT EXISTS saved_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL UNIQUE,
          date_from TEXT NOT NULL,
          date_to TEXT NOT NULL,
          notes TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          CHECK (date_from <= date_to)
        );

        CREATE TABLE IF NOT EXISTS camera_labels (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          camera_normalized TEXT NOT NULL UNIQUE,
          label TEXT NOT NULL,
          normalized_label TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_camera_labels_label
          ON camera_labels(normalized_label);
      `)
    }
  },
  {
    version: 21,
    name: 'semantic_emb_file_loc_index',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_semantic_emb_file_loc
          ON photo_semantic_embeddings(file_location_id);
      `)
    }
  },
  {
    version: 22,
    name: 'photo_thumbnail_prep_state',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_thumbnail_state (
          file_location_id INTEGER PRIMARY KEY REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL,
          content_sha256 TEXT,
          observed_byte_size INTEGER NOT NULL CHECK (observed_byte_size >= 0),
          observed_mtime_ms REAL,
          recipe_version TEXT NOT NULL,
          cache_key TEXT,
          status TEXT NOT NULL CHECK (status IN ('ready', 'unsupported', 'unavailable', 'failed')),
          error_code TEXT,
          error_message TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 0),
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_photo_thumb_state_status
          ON photo_thumbnail_state(status, recipe_version);
      `)
    }
  },
  {
    version: 23,
    name: 'media_kind_and_video_metadata',
    up: (db: DatabaseSync) => {
      const fileLocCols = getTableColumns(db, 'file_locations')
      if (!fileLocCols.includes('media_kind')) {
        db.exec(`
          ALTER TABLE file_locations
            ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'photo'
            CHECK (media_kind IN ('photo', 'video', 'document'));
        `)
      }
      if (!fileLocCols.includes('media_kind_inspected_at_ms')) {
        db.exec(`
          ALTER TABLE file_locations
            ADD COLUMN media_kind_inspected_at_ms INTEGER;
        `)
      }

      db.exec(`
        UPDATE file_locations
        SET media_kind = 'document'
        WHERE category = 'document' AND media_kind != 'document';

        CREATE INDEX IF NOT EXISTS idx_file_locations_media_kind
          ON file_locations(category, media_kind);

        CREATE TABLE IF NOT EXISTS video_media_metadata (
          file_location_id INTEGER PRIMARY KEY REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          container_format TEXT NOT NULL CHECK (container_format IN ('mp4', 'quicktime', 'webm')),
          video_codec TEXT,
          audio_codec TEXT,
          duration_ms INTEGER,
          width_px INTEGER,
          height_px INTEGER,
          is_playable_structure INTEGER NOT NULL DEFAULT 1 CHECK (is_playable_structure IN (0, 1)),
          structure_error TEXT,
          inspected_at_ms INTEGER NOT NULL
        );
      `)
    }
  },
  {
    version: 24,
    name: 'add_scan_job_skipped_reasons',
    up: (db: DatabaseSync) => {
      const cols = getTableColumns(db, 'scan_jobs')
      if (!cols.includes('skipped_reasons_json')) {
        db.exec(`ALTER TABLE scan_jobs ADD COLUMN skipped_reasons_json TEXT;`)
      }
    }
  },
  {
    version: 25,
    name: 'people_and_pets_identity_foundation',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS identities (
          id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('person', 'pet')),
          species TEXT NOT NULL,
          display_name TEXT,
          normalized_name TEXT,
          is_named INTEGER NOT NULL DEFAULT 0 CHECK (is_named IN (0, 1)),
          birth_precision TEXT NOT NULL DEFAULT 'unknown' CHECK (
            birth_precision IN ('exact', 'approximate', 'year', 'unknown')
          ),
          birth_date_iso TEXT,
          birth_year INTEGER,
          birth_window_days INTEGER,
          death_date_iso TEXT,
          preferred_observation_id TEXT,
          recognition_enabled INTEGER NOT NULL DEFAULT 1 CHECK (recognition_enabled IN (0, 1)),
          is_hidden INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden IN (0, 1)),
          is_ignored_unknown INTEGER NOT NULL DEFAULT 0 CHECK (is_ignored_unknown IN (0, 1)),
          merged_into_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_identities_kind_named
          ON identities(kind, is_named, is_hidden, is_ignored_unknown);
        CREATE INDEX IF NOT EXISTS idx_identities_normalized_name
          ON identities(normalized_name);

        CREATE TABLE IF NOT EXISTS identity_aliases (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
          alias TEXT NOT NULL,
          normalized_alias TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          UNIQUE (identity_id, normalized_alias)
        );

        CREATE INDEX IF NOT EXISTS idx_identity_aliases_norm
          ON identity_aliases(normalized_alias);

        CREATE TABLE IF NOT EXISTS identity_relationships (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
          related_to_identity_id TEXT REFERENCES identities(id) ON DELETE CASCADE,
          relationship_label TEXT NOT NULL,
          normalized_label TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'user' CHECK (source = 'user'),
          created_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_identity_rel_identity
          ON identity_relationships(identity_id);
        CREATE INDEX IF NOT EXISTS idx_identity_rel_label
          ON identity_relationships(normalized_label);

        CREATE TABLE IF NOT EXISTS identity_observations (
          id TEXT PRIMARY KEY NOT NULL,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT,
          content_revision TEXT NOT NULL,
          media_kind TEXT NOT NULL DEFAULT 'photo' CHECK (media_kind IN ('photo', 'video')),
          video_timestamp_ms INTEGER,
          video_end_timestamp_ms INTEGER,
          video_track_id TEXT,
          subject_kind TEXT NOT NULL CHECK (subject_kind IN ('human_face', 'pet', 'manual')),
          species TEXT NOT NULL,
          bbox_x REAL NOT NULL CHECK (bbox_x >= 0 AND bbox_x <= 1),
          bbox_y REAL NOT NULL CHECK (bbox_y >= 0 AND bbox_y <= 1),
          bbox_w REAL NOT NULL CHECK (bbox_w > 0 AND bbox_w <= 1),
          bbox_h REAL NOT NULL CHECK (bbox_h > 0 AND bbox_h <= 1),
          landmarks_json TEXT,
          detection_source TEXT NOT NULL CHECK (detection_source IN ('auto_detector', 'user_manual')),
          detector_model_id TEXT,
          detector_version TEXT,
          detection_confidence REAL,
          quality_score REAL,
          identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL,
          assignment_state TEXT NOT NULL DEFAULT 'unknown' CHECK (
            assignment_state IN ('confirmed', 'auto_matched', 'needs_review', 'unknown')
          ),
          suggested_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL,
          suggestion_score REAL,
          suggestion_margin REAL,
          suggestion_reason TEXT,
          cluster_id TEXT,
          is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_id_obs_file_active
          ON identity_observations(file_location_id, is_active);
        CREATE INDEX IF NOT EXISTS idx_id_obs_identity_state
          ON identity_observations(identity_id, assignment_state, is_active);
        CREATE INDEX IF NOT EXISTS idx_id_obs_suggested
          ON identity_observations(suggested_identity_id, assignment_state, is_active);
        CREATE INDEX IF NOT EXISTS idx_id_obs_sha_active
          ON identity_observations(content_sha256, is_active);

        CREATE TABLE IF NOT EXISTS identity_embeddings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          observation_id TEXT NOT NULL REFERENCES identity_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT,
          model_id TEXT NOT NULL,
          model_commit TEXT NOT NULL,
          model_manifest_sha256 TEXT NOT NULL,
          preprocessing_version TEXT NOT NULL,
          dimensions INTEGER NOT NULL CHECK (dimensions > 0),
          vector_blob BLOB NOT NULL,
          created_at_ms INTEGER NOT NULL,
          UNIQUE (observation_id, model_id, model_manifest_sha256, preprocessing_version)
        );

        CREATE INDEX IF NOT EXISTS idx_id_emb_obs_model
          ON identity_embeddings(observation_id, model_id);
        CREATE INDEX IF NOT EXISTS idx_id_emb_sha_model
          ON identity_embeddings(content_sha256, model_id, preprocessing_version);

        CREATE TABLE IF NOT EXISTS identity_observation_rejections (
          observation_id TEXT NOT NULL REFERENCES identity_observations(id) ON DELETE CASCADE,
          identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
          rejected_at_ms INTEGER NOT NULL,
          PRIMARY KEY (observation_id, identity_id)
        );

        CREATE INDEX IF NOT EXISTS idx_id_rej_identity
          ON identity_observation_rejections(identity_id);

        CREATE TABLE IF NOT EXISTS identity_references (
          observation_id TEXT PRIMARY KEY NOT NULL REFERENCES identity_observations(id) ON DELETE CASCADE,
          identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
          age_bucket TEXT NOT NULL DEFAULT 'undated',
          age_at_photo_years REAL,
          created_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_id_ref_identity_bucket
          ON identity_references(identity_id, age_bucket);

        CREATE TABLE IF NOT EXISTS photo_user_date_annotations (
          file_location_id INTEGER PRIMARY KEY NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          date_precision TEXT NOT NULL CHECK (
            date_precision IN ('exact', 'month', 'year', 'range', 'unreliable_exif')
          ),
          date_from TEXT,
          date_to TEXT,
          display_label TEXT,
          note TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS identity_photo_coverage (
          file_location_id INTEGER PRIMARY KEY NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT,
          content_revision TEXT NOT NULL,
          human_model_version TEXT,
          pet_model_version TEXT,
          status TEXT NOT NULL CHECK (status IN ('analyzed', 'no_subjects', 'unsupported', 'error')),
          subject_count INTEGER NOT NULL DEFAULT 0 CHECK (subject_count >= 0),
          error_code TEXT,
          error_message TEXT,
          analyzed_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_id_coverage_status
          ON identity_photo_coverage(status, human_model_version, pet_model_version);

        CREATE TABLE IF NOT EXISTS identity_index_jobs (
          id TEXT PRIMARY KEY NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'paused', 'cancelled', 'interrupted', 'failed', 'completed')
          ),
          scope_mode TEXT NOT NULL CHECK (scope_mode IN ('all', 'human', 'pet', 'incremental')),
          human_model_version TEXT,
          pet_model_version TEXT,
          total_photos INTEGER NOT NULL DEFAULT 0,
          processed_photos INTEGER NOT NULL DEFAULT 0,
          reused_photos INTEGER NOT NULL DEFAULT 0,
          analyzed_photos INTEGER NOT NULL DEFAULT 0,
          unsupported_photos INTEGER NOT NULL DEFAULT 0,
          failed_photos INTEGER NOT NULL DEFAULT 0,
          detected_faces INTEGER NOT NULL DEFAULT 0,
          detected_pets INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          started_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          completed_at_ms INTEGER
        );

        CREATE TABLE IF NOT EXISTS identity_index_job_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL REFERENCES identity_index_jobs(id) ON DELETE CASCADE,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          original_path TEXT NOT NULL,
          discovery_observation_id INTEGER NOT NULL,
          expected_byte_size INTEGER NOT NULL,
          expected_mtime_ms REAL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'processed', 'reused', 'unsupported', 'failed')
          ),
          error_code TEXT,
          error_message TEXT,
          updated_at_ms INTEGER NOT NULL,
          UNIQUE (job_id, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_id_job_items_job_status
          ON identity_index_job_items(job_id, status, id);

        CREATE TABLE IF NOT EXISTS identity_action_history (
          id TEXT PRIMARY KEY NOT NULL,
          action_kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          undone_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_id_action_history_created
          ON identity_action_history(created_at_ms DESC);
      `)
    }
  },
  {
    version: 26,
    name: 'home_favorites_pinned_identities_and_memories',
    up: (db: DatabaseSync) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_favorites (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
          is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
          favorited_at_ms INTEGER,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_favorites_unique_current
          ON photo_favorites(file_location_id) WHERE is_current = 1;

        CREATE INDEX IF NOT EXISTS idx_photo_favorites_active_time
          ON photo_favorites(is_current, is_favorite, favorited_at_ms DESC, file_location_id ASC);

        CREATE TABLE IF NOT EXISTS home_dismissed_memories (
          memory_key TEXT PRIMARY KEY NOT NULL,
          dismissed_at_ms INTEGER NOT NULL
        );
      `)

      const identityCols = getTableColumns(db, 'identities')
      if (!identityCols.includes('is_pinned')) {
        db.exec(
          'ALTER TABLE identities ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1));'
        )
      }
      if (!identityCols.includes('last_viewed_at_ms')) {
        db.exec('ALTER TABLE identities ADD COLUMN last_viewed_at_ms INTEGER;')
      }
    }
  },
  {
    version: 27,
    name: 'backup_freshness_exclusions_and_verifications',
    up: (db: DatabaseSync) => {
      const destCols = getTableColumns(db, 'backup_destinations')
      if (!destCols.includes('last_verified_fingerprint')) {
        db.exec('ALTER TABLE backup_destinations ADD COLUMN last_verified_fingerprint TEXT;')
      }

      const jobCols = getTableColumns(db, 'backup_jobs')
      if (!jobCols.includes('last_verified_fingerprint')) {
        db.exec('ALTER TABLE backup_jobs ADD COLUMN last_verified_fingerprint TEXT;')
      }
      if (!jobCols.includes('verified_at_ms')) {
        db.exec('ALTER TABLE backup_jobs ADD COLUMN verified_at_ms INTEGER;')
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_excluded_vault_copies (
          vault_id TEXT NOT NULL,
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          file_name TEXT,
          reason TEXT NOT NULL DEFAULT 'user_excluded',
          excluded_at_ms INTEGER NOT NULL,
          PRIMARY KEY (vault_id, sha256)
        );
      `)

      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_snapshot_verifications (
          destination_id TEXT NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
          snapshot_id TEXT NOT NULL,
          repository_id TEXT,
          verified_at_ms INTEGER NOT NULL,
          PRIMARY KEY (destination_id, snapshot_id)
        );
        CREATE INDEX IF NOT EXISTS idx_backup_snapshot_verifications_dest_time
          ON backup_snapshot_verifications(destination_id, verified_at_ms DESC);
      `)

      db.exec(`
        INSERT OR IGNORE INTO backup_snapshot_verifications (
          destination_id, snapshot_id, repository_id, verified_at_ms
        )
        SELECT id, last_verified_snapshot_id, repository_id, last_verified_at_ms
        FROM backup_destinations
        WHERE last_verified_snapshot_id IS NOT NULL
          AND last_verified_at_ms IS NOT NULL;
      `)

      db.exec(`
        UPDATE backup_jobs
        SET verified_at_ms = (
          SELECT d.last_verified_at_ms
          FROM backup_destinations d
          WHERE d.id = backup_jobs.destination_id
            AND d.last_verified_snapshot_id = backup_jobs.snapshot_id
            AND d.last_verified_at_ms IS NOT NULL
        )
        WHERE status = 'completed'
          AND verified_at_ms IS NULL
          AND EXISTS (
            SELECT 1
            FROM backup_destinations d
            WHERE d.id = backup_jobs.destination_id
              AND d.last_verified_snapshot_id = backup_jobs.snapshot_id
              AND d.last_verified_at_ms IS NOT NULL
          );
      `)
    }
  },
  {
    version: 28,
    name: 'stage6_identity_search_indexes',
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_id_obs_file_identity_active
          ON identity_observations(file_location_id, identity_id, is_active, assignment_state);
        CREATE INDEX IF NOT EXISTS idx_id_obs_identity_active_file
          ON identity_observations(identity_id, is_active, assignment_state, file_location_id);
      `)
    }
  },
  {
    version: 29,
    name: 'stage7_life_story_and_milestones',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS identity_life_story_preferences (
          identity_id TEXT PRIMARY KEY REFERENCES identities(id) ON DELETE CASCADE,
          view_mode TEXT NOT NULL DEFAULT 'timeline'
            CHECK (view_mode IN ('timeline', 'milestones', 'then_and_now')),
          grouping TEXT NOT NULL DEFAULT 'earliest'
            CHECK (grouping IN ('earliest', 'latest', 'year', 'month', 'age', 'life_stage')),
          confirmed_only INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_only IN (0, 1)),
          date_from TEXT,
          date_to TEXT,
          age_min_months INTEGER,
          age_max_months INTEGER,
          slideshow_interval_ms INTEGER NOT NULL DEFAULT 4000,
          slideshow_repeat INTEGER NOT NULL DEFAULT 0 CHECK (slideshow_repeat IN (0, 1)),
          slideshow_show_captions INTEGER NOT NULL DEFAULT 1 CHECK (slideshow_show_captions IN (0, 1)),
          updated_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS identity_milestone_overrides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
          slot_key TEXT NOT NULL,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          override_kind TEXT NOT NULL CHECK (override_kind IN ('selected', 'excluded')),
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          UNIQUE (identity_id, slot_key, file_location_id)
        );

        CREATE INDEX IF NOT EXISTS idx_milestone_overrides_identity
          ON identity_milestone_overrides(identity_id, override_kind);
      `)
    }
  },
  {
    version: 30,
    name: 'document_visual_embeddings',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS document_visual_embeddings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
          content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
          content_revision TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('pdf_page', 'docx_image')),
          page_number INTEGER CHECK (page_number IS NULL OR page_number >= 1),
          image_ref TEXT NOT NULL,
          model_id TEXT NOT NULL,
          model_commit TEXT NOT NULL,
          model_manifest_sha256 TEXT NOT NULL,
          preprocessing_version TEXT NOT NULL,
          embedding_dimensions INTEGER NOT NULL CHECK (embedding_dimensions > 0),
          embedding_blob BLOB NOT NULL,
          created_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE INDEX IF NOT EXISTS idx_doc_visual_emb_file_current
          ON document_visual_embeddings(file_location_id, is_current);
        CREATE INDEX IF NOT EXISTS idx_doc_visual_emb_model_current
          ON document_visual_embeddings(model_id, model_commit, model_manifest_sha256, is_current);
      `)
    }
  },
  {
    version: 31,
    name: 'video_integrity_recovery_and_keyframes',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS video_integrity_reports (
          file_location_id INTEGER PRIMARY KEY REFERENCES file_locations(id) ON DELETE CASCADE,
          detected_format TEXT NOT NULL,
          extension_mismatch INTEGER NOT NULL DEFAULT 0 CHECK (extension_mismatch IN (0, 1)),
          copy_verified INTEGER NOT NULL DEFAULT 0 CHECK (copy_verified IN (0, 1)),
          container_readable INTEGER NOT NULL DEFAULT 0 CHECK (container_readable IN (0, 1)),
          video_stream_detected INTEGER NOT NULL DEFAULT 0 CHECK (video_stream_detected IN (0, 1)),
          audio_stream_detected INTEGER NOT NULL DEFAULT 0 CHECK (audio_stream_detected IN (0, 1)),
          playback_supported INTEGER NOT NULL DEFAULT 0 CHECK (playback_supported IN (0, 1)),
          integrity_level TEXT NOT NULL CHECK (integrity_level IN ('not_checked', 'structure_only', 'full_decode')),
          review_category TEXT NOT NULL CHECK (review_category IN ('ready_to_play', 'needs_attention', 'unsupported_format', 'possibly_damaged', 'recovery_available', 'recovered_copy')),
          plain_summary TEXT NOT NULL,
          technical_detail TEXT,
          duration_ms INTEGER,
          width_px INTEGER,
          height_px INTEGER,
          rotation_deg REAL,
          codec_label TEXT,
          checked_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS video_recovery_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          mode TEXT NOT NULL CHECK (mode IN ('remux', 'playable_copy', 'partial_recovery')),
          status TEXT NOT NULL CHECK (status IN ('recovered', 'playable_copy_created', 'partial_recovery', 'unsupported_format', 'unable_to_recover', 'ffmpeg_unavailable', 'cancelled')),
          derived_path TEXT,
          derived_sha256 TEXT,
          derived_byte_size INTEGER,
          duration_ms INTEGER,
          width_px INTEGER,
          height_px INTEGER,
          video_stream_preserved INTEGER CHECK (video_stream_preserved IS NULL OR video_stream_preserved IN (0, 1)),
          audio_stream_preserved INTEGER CHECK (audio_stream_preserved IS NULL OR audio_stream_preserved IN (0, 1)),
          decode_verified INTEGER NOT NULL DEFAULT 0 CHECK (decode_verified IN (0, 1)),
          comparison_notes TEXT,
          plain_summary TEXT NOT NULL,
          technical_detail TEXT,
          created_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_video_recovery_source
          ON video_recovery_records(source_location_id, created_at_ms DESC);

        CREATE TABLE IF NOT EXISTS video_keyframes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
          frame_index INTEGER NOT NULL CHECK (frame_index >= 0),
          timestamp_ms INTEGER NOT NULL CHECK (timestamp_ms >= 0),
          embedding_dimensions INTEGER CHECK (embedding_dimensions IS NULL OR embedding_dimensions > 0),
          embedding_blob BLOB,
          model_id TEXT,
          created_at_ms INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1))
        );

        CREATE INDEX IF NOT EXISTS idx_video_keyframes_file_current
          ON video_keyframes(file_location_id, is_current);
      `)
    }
  },
  {
    version: 32,
    name: 'video_identity_processing_status',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS video_identity_processing (
          file_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
          content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
          modality TEXT NOT NULL CHECK (modality IN ('human', 'pet')),
          model_version TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('completed_with_subjects', 'completed_no_subjects', 'failed', 'interrupted')),
          subjects_found INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          processed_at_ms INTEGER NOT NULL,
          PRIMARY KEY (file_location_id, modality)
        );

        CREATE INDEX IF NOT EXISTS idx_video_id_proc_modality_status
          ON video_identity_processing(modality, status);
      `)
    }
  },
  {
    version: 33,
    name: 'video_metadata_hash_binding_and_search_indexes',
    up: (db) => {
      // 1. Rebuild video_media_metadata with content_sha256, confirmed container capture date
      //    columns, and widened container_format check (preserving existing rows & discovery links).
      const vmmCols = getTableColumns(db, 'video_media_metadata')
      if (!vmmCols.includes('content_sha256')) {
        db.exec(`
          CREATE TABLE video_media_metadata_v33 (
            file_location_id INTEGER PRIMARY KEY REFERENCES file_locations(id) ON DELETE CASCADE,
            discovery_observation_id INTEGER NOT NULL REFERENCES discovery_observations(id) ON DELETE CASCADE,
            content_sha256 TEXT,
            container_format TEXT NOT NULL CHECK (container_format IN ('mp4', 'quicktime', 'webm', 'avi', 'mkv', 'mpeg', 'other')),
            video_codec TEXT,
            audio_codec TEXT,
            duration_ms INTEGER,
            width_px INTEGER,
            height_px INTEGER,
            capture_date_ms INTEGER,
            capture_calendar_date TEXT,
            capture_date_source TEXT,
            is_playable_structure INTEGER NOT NULL DEFAULT 1 CHECK (is_playable_structure IN (0, 1)),
            structure_error TEXT,
            inspected_at_ms INTEGER NOT NULL
          );

          INSERT INTO video_media_metadata_v33 (
            file_location_id, discovery_observation_id, content_sha256, container_format,
            video_codec, audio_codec, duration_ms, width_px, height_px,
            capture_date_ms, capture_calendar_date, capture_date_source,
            is_playable_structure, structure_error, inspected_at_ms
          )
          SELECT
            vm.file_location_id,
            vm.discovery_observation_id,
            (SELECT ho.sha256
               FROM hash_observations ho
              WHERE ho.discovery_observation_id = vm.discovery_observation_id
                AND ho.is_active = 1
              ORDER BY ho.id DESC
              LIMIT 1),
            CASE
              WHEN vm.container_format IN ('mp4', 'quicktime', 'webm', 'avi', 'mkv', 'mpeg', 'other')
                THEN vm.container_format
              ELSE 'other'
            END,
            vm.video_codec,
            vm.audio_codec,
            vm.duration_ms,
            vm.width_px,
            vm.height_px,
            NULL,
            NULL,
            NULL,
            vm.is_playable_structure,
            vm.structure_error,
            vm.inspected_at_ms
          FROM video_media_metadata vm;

          DROP TABLE video_media_metadata;
          ALTER TABLE video_media_metadata_v33 RENAME TO video_media_metadata;
        `)
      }

      // 2. Bind video_integrity_reports to content_sha256 & discovery_observation_id.
      //    Backfill ONLY when the current observation was already observed at or before checked_at_ms
      //    so reports predating a file replacement remain NULL (treated as stale/historical).
      const virCols = getTableColumns(db, 'video_integrity_reports')
      const addedVirHashCol = !virCols.includes('content_sha256')
      if (addedVirHashCol) {
        db.exec(`ALTER TABLE video_integrity_reports ADD COLUMN content_sha256 TEXT;`)
      }
      if (!virCols.includes('discovery_observation_id')) {
        db.exec(`ALTER TABLE video_integrity_reports ADD COLUMN discovery_observation_id INTEGER;`)
      }
      if (addedVirHashCol) {
        db.exec(`
          UPDATE video_integrity_reports
          SET
            discovery_observation_id = (
              SELECT obs.id
                FROM discovery_observations obs
               WHERE obs.file_location_id = video_integrity_reports.file_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= video_integrity_reports.checked_at_ms
                 AND NOT EXISTS (
                   SELECT 1 FROM hash_observations prev_ho
                    WHERE prev_ho.discovery_observation_id = obs.id
                      AND prev_ho.is_active = 0
                      AND prev_ho.hashed_at_ms <= video_integrity_reports.checked_at_ms
                 )
               ORDER BY obs.id DESC
               LIMIT 1
            ),
            content_sha256 = (
              SELECT ho.sha256
                FROM discovery_observations obs
                INNER JOIN hash_observations ho
                  ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
               WHERE obs.file_location_id = video_integrity_reports.file_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= video_integrity_reports.checked_at_ms
                 AND ho.hashed_at_ms <= video_integrity_reports.checked_at_ms
                 AND NOT EXISTS (
                   SELECT 1 FROM hash_observations prev_ho
                    WHERE prev_ho.discovery_observation_id = obs.id
                      AND prev_ho.is_active = 0
                      AND prev_ho.hashed_at_ms <= video_integrity_reports.checked_at_ms
                 )
               ORDER BY ho.id DESC
               LIMIT 1
            )
          WHERE content_sha256 IS NULL;
        `)
      }

      // 3. Bind video_recovery_records to source_content_sha256 & source_discovery_observation_id.
      //    Never delete historical recovery provenance rows.
      const vrrCols = getTableColumns(db, 'video_recovery_records')
      const addedVrrHashCol = !vrrCols.includes('source_content_sha256')
      if (addedVrrHashCol) {
        db.exec(`ALTER TABLE video_recovery_records ADD COLUMN source_content_sha256 TEXT;`)
      }
      if (!vrrCols.includes('source_discovery_observation_id')) {
        db.exec(
          `ALTER TABLE video_recovery_records ADD COLUMN source_discovery_observation_id INTEGER;`
        )
      }
      if (addedVrrHashCol) {
        db.exec(`
          UPDATE video_recovery_records
          SET
            source_discovery_observation_id = (
              SELECT obs.id
                FROM discovery_observations obs
               WHERE obs.file_location_id = video_recovery_records.source_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= video_recovery_records.created_at_ms
                 AND NOT EXISTS (
                   SELECT 1 FROM hash_observations prev_ho
                    WHERE prev_ho.discovery_observation_id = obs.id
                      AND prev_ho.is_active = 0
                      AND prev_ho.hashed_at_ms <= video_recovery_records.created_at_ms
                 )
               ORDER BY obs.id DESC
               LIMIT 1
            ),
            source_content_sha256 = (
              SELECT ho.sha256
                FROM discovery_observations obs
                INNER JOIN hash_observations ho
                  ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
               WHERE obs.file_location_id = video_recovery_records.source_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= video_recovery_records.created_at_ms
                 AND ho.hashed_at_ms <= video_recovery_records.created_at_ms
                 AND NOT EXISTS (
                   SELECT 1 FROM hash_observations prev_ho
                    WHERE prev_ho.discovery_observation_id = obs.id
                      AND prev_ho.is_active = 0
                      AND prev_ho.hashed_at_ms <= video_recovery_records.created_at_ms
                 )
               ORDER BY ho.id DESC
               LIMIT 1
            )
          WHERE source_content_sha256 IS NULL;
        `)
      }

      // 4. B8 search & hash-binding indexes
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_video_keyframes_model_current_file
          ON video_keyframes(is_current, model_id, file_location_id, content_sha256);
        CREATE INDEX IF NOT EXISTS idx_video_keyframes_file_hash_model
          ON video_keyframes(file_location_id, content_sha256, model_id, is_current);
        CREATE INDEX IF NOT EXISTS idx_id_obs_media_active_identity
          ON identity_observations(media_kind, is_active, identity_id, assignment_state, file_location_id);
        CREATE INDEX IF NOT EXISTS idx_id_obs_media_active_file_hash
          ON identity_observations(media_kind, is_active, file_location_id, content_sha256);
        CREATE INDEX IF NOT EXISTS idx_id_obs_ref_lookup
          ON identity_observations(subject_kind, assignment_state, is_active);
        CREATE INDEX IF NOT EXISTS idx_video_integrity_file_hash
          ON video_integrity_reports(file_location_id, content_sha256);
        CREATE INDEX IF NOT EXISTS idx_video_media_file_hash
          ON video_media_metadata(file_location_id, content_sha256);
        CREATE INDEX IF NOT EXISTS idx_video_recovery_source_hash
          ON video_recovery_records(source_location_id, source_content_sha256, decode_verified, created_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_file_locations_media_kind_only
          ON file_locations(media_kind);
      `)
    }
  },
  {
    version: 34,
    name: 'video_fk_integrity_and_legacy_identity_reconciliation',
    up: (db) => {
      // 1. Rebuild video_integrity_reports with FK ON DELETE SET NULL on discovery_observation_id.
      //    Clean any dangling observation references first so PRAGMA foreign_key_check is clean.
      const virCols = getTableColumns(db, 'video_integrity_reports')
      if (virCols.includes('discovery_observation_id')) {
        db.exec(`
          UPDATE video_integrity_reports
          SET discovery_observation_id = NULL
          WHERE discovery_observation_id IS NOT NULL
            AND discovery_observation_id NOT IN (SELECT id FROM discovery_observations);

          CREATE TABLE video_integrity_reports_v34 (
            file_location_id INTEGER PRIMARY KEY REFERENCES file_locations(id) ON DELETE CASCADE,
            detected_format TEXT NOT NULL,
            extension_mismatch INTEGER NOT NULL DEFAULT 0 CHECK (extension_mismatch IN (0, 1)),
            copy_verified INTEGER NOT NULL DEFAULT 0 CHECK (copy_verified IN (0, 1)),
            container_readable INTEGER NOT NULL DEFAULT 0 CHECK (container_readable IN (0, 1)),
            video_stream_detected INTEGER NOT NULL DEFAULT 0 CHECK (video_stream_detected IN (0, 1)),
            audio_stream_detected INTEGER NOT NULL DEFAULT 0 CHECK (audio_stream_detected IN (0, 1)),
            playback_supported INTEGER NOT NULL DEFAULT 0 CHECK (playback_supported IN (0, 1)),
            integrity_level TEXT NOT NULL CHECK (integrity_level IN ('not_checked', 'structure_only', 'full_decode')),
            review_category TEXT NOT NULL CHECK (review_category IN ('ready_to_play', 'needs_attention', 'unsupported_format', 'possibly_damaged', 'recovery_available', 'recovered_copy')),
            plain_summary TEXT NOT NULL,
            technical_detail TEXT,
            duration_ms INTEGER,
            width_px INTEGER,
            height_px INTEGER,
            rotation_deg REAL,
            codec_label TEXT,
            checked_at_ms INTEGER NOT NULL,
            content_sha256 TEXT,
            discovery_observation_id INTEGER REFERENCES discovery_observations(id) ON DELETE SET NULL
          );

          INSERT INTO video_integrity_reports_v34 (
            file_location_id, detected_format, extension_mismatch, copy_verified,
            container_readable, video_stream_detected, audio_stream_detected, playback_supported,
            integrity_level, review_category, plain_summary, technical_detail,
            duration_ms, width_px, height_px, rotation_deg, codec_label,
            checked_at_ms, content_sha256, discovery_observation_id
          )
          SELECT
            file_location_id, detected_format, extension_mismatch, copy_verified,
            container_readable, video_stream_detected, audio_stream_detected, playback_supported,
            integrity_level, review_category, plain_summary, technical_detail,
            duration_ms, width_px, height_px, rotation_deg, codec_label,
            checked_at_ms, content_sha256, discovery_observation_id
          FROM video_integrity_reports;

          DROP TABLE video_integrity_reports;
          ALTER TABLE video_integrity_reports_v34 RENAME TO video_integrity_reports;

          CREATE INDEX IF NOT EXISTS idx_video_integrity_file_hash
            ON video_integrity_reports(file_location_id, content_sha256);
        `)
      }

      // 2. Rebuild video_recovery_records with FK ON DELETE SET NULL on source_discovery_observation_id.
      //    Preserve all historical recovery provenance rows and explicit IDs.
      const vrrCols = getTableColumns(db, 'video_recovery_records')
      if (vrrCols.includes('source_discovery_observation_id')) {
        db.exec(`
          UPDATE video_recovery_records
          SET source_discovery_observation_id = NULL
          WHERE source_discovery_observation_id IS NOT NULL
            AND source_discovery_observation_id NOT IN (SELECT id FROM discovery_observations);

          CREATE TABLE video_recovery_records_v34 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_location_id INTEGER NOT NULL REFERENCES file_locations(id) ON DELETE CASCADE,
            mode TEXT NOT NULL CHECK (mode IN ('remux', 'playable_copy', 'partial_recovery')),
            status TEXT NOT NULL CHECK (status IN ('recovered', 'playable_copy_created', 'partial_recovery', 'unsupported_format', 'unable_to_recover', 'ffmpeg_unavailable', 'cancelled')),
            derived_path TEXT,
            derived_sha256 TEXT,
            derived_byte_size INTEGER,
            duration_ms INTEGER,
            width_px INTEGER,
            height_px INTEGER,
            video_stream_preserved INTEGER CHECK (video_stream_preserved IS NULL OR video_stream_preserved IN (0, 1)),
            audio_stream_preserved INTEGER CHECK (audio_stream_preserved IS NULL OR audio_stream_preserved IN (0, 1)),
            decode_verified INTEGER NOT NULL DEFAULT 0 CHECK (decode_verified IN (0, 1)),
            comparison_notes TEXT,
            plain_summary TEXT NOT NULL,
            technical_detail TEXT,
            created_at_ms INTEGER NOT NULL,
            source_content_sha256 TEXT,
            source_discovery_observation_id INTEGER REFERENCES discovery_observations(id) ON DELETE SET NULL
          );

          INSERT INTO video_recovery_records_v34 (
            id, source_location_id, mode, status, derived_path, derived_sha256, derived_byte_size,
            duration_ms, width_px, height_px, video_stream_preserved, audio_stream_preserved,
            decode_verified, comparison_notes, plain_summary, technical_detail, created_at_ms,
            source_content_sha256, source_discovery_observation_id
          )
          SELECT
            id, source_location_id, mode, status, derived_path, derived_sha256, derived_byte_size,
            duration_ms, width_px, height_px, video_stream_preserved, audio_stream_preserved,
            decode_verified, comparison_notes, plain_summary, technical_detail, created_at_ms,
            source_content_sha256, source_discovery_observation_id
          FROM video_recovery_records;

          DROP TABLE video_recovery_records;
          ALTER TABLE video_recovery_records_v34 RENAME TO video_recovery_records;

          CREATE INDEX IF NOT EXISTS idx_video_recovery_source
            ON video_recovery_records(source_location_id, created_at_ms DESC);
          CREATE INDEX IF NOT EXISTS idx_video_recovery_source_hash
            ON video_recovery_records(source_location_id, source_content_sha256, decode_verified, created_at_ms DESC);
        `)
      }

      // 3. Ensure video_media_metadata has no dangling observation links (FK is ON DELETE CASCADE from v33).
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_video_media_file_hash
          ON video_media_metadata(file_location_id, content_sha256);
      `)

      // 4. Safe legacy identity_observations reconciliation (A1):
      //    - Bind discovery_observation_id ONLY when the file has a single discovery_observations
      //      row ever (COUNT(*) = 1), it is current, observed_at_ms <= io.created_at_ms + 60000, AND
      //      either the file has no active hash observation OR the active hash observation also
      //      satisfies the hash-binding rule (hashed_at_ms <= io.created_at_ms + 60000 or no prior
      //      inactive hash row for that observation).
      //    - Otherwise leave BOTH columns NULL, preserve the row & confirmed identity/name, set
      //      is_active = 0, and add a non-destructive re-confirmation note if suggestion_reason is empty/null.
      const idObsCols = getTableColumns(db, 'identity_observations')
      if (
        idObsCols.includes('content_sha256') &&
        idObsCols.includes('discovery_observation_id') &&
        idObsCols.includes('suggestion_reason')
      ) {
        db.exec(`
          UPDATE identity_observations
          SET
            discovery_observation_id = (
              SELECT obs.id
                FROM discovery_observations obs
               WHERE obs.file_location_id = identity_observations.file_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= identity_observations.created_at_ms + 60000
                 AND (
                   SELECT COUNT(*)
                     FROM discovery_observations all_obs
                    WHERE all_obs.file_location_id = identity_observations.file_location_id
                 ) = 1
               LIMIT 1
            ),
            content_sha256 = (
              SELECT ho.sha256
                FROM discovery_observations obs
                INNER JOIN hash_observations ho
                  ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
               WHERE obs.file_location_id = identity_observations.file_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= identity_observations.created_at_ms + 60000
                 AND (
                   SELECT COUNT(*)
                     FROM discovery_observations all_obs
                    WHERE all_obs.file_location_id = identity_observations.file_location_id
                 ) = 1
                 AND (
                   ho.hashed_at_ms <= identity_observations.created_at_ms + 60000
                   OR NOT EXISTS (
                     SELECT 1 FROM hash_observations prev_ho
                      WHERE prev_ho.discovery_observation_id = obs.id
                        AND prev_ho.is_active = 0
                   )
                 )
               ORDER BY ho.id DESC
               LIMIT 1
            )
          WHERE content_sha256 IS NULL
            AND discovery_observation_id IS NULL
            AND EXISTS (
              SELECT 1
                FROM discovery_observations obs
               WHERE obs.file_location_id = identity_observations.file_location_id
                 AND obs.is_current = 1
                 AND obs.observed_at_ms <= identity_observations.created_at_ms + 60000
                 AND (
                   SELECT COUNT(*)
                     FROM discovery_observations all_obs
                    WHERE all_obs.file_location_id = identity_observations.file_location_id
                 ) = 1
                 AND (
                   NOT EXISTS (
                     SELECT 1 FROM hash_observations active_ho
                      WHERE active_ho.discovery_observation_id = obs.id
                        AND active_ho.is_active = 1
                   )
                   OR EXISTS (
                     SELECT 1 FROM hash_observations active_ho
                      WHERE active_ho.discovery_observation_id = obs.id
                        AND active_ho.is_active = 1
                        AND (
                          active_ho.hashed_at_ms <= identity_observations.created_at_ms + 60000
                          OR NOT EXISTS (
                            SELECT 1 FROM hash_observations prev_ho
                             WHERE prev_ho.discovery_observation_id = obs.id
                               AND prev_ho.is_active = 0
                          )
                        )
                   )
                 )
            );

          UPDATE identity_observations
          SET
            is_active = 0,
            suggestion_reason = CASE
              WHEN suggestion_reason IS NULL OR TRIM(suggestion_reason) = ''
                THEN 'Legacy observation requires re-confirmation after file change'
              ELSE suggestion_reason
            END
          WHERE content_sha256 IS NULL
            AND discovery_observation_id IS NULL;
        `)
      }
    }
  },
  {
    version: 35,
    name: 'batch4_query_performance_indexes',
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_discovery_current_observed
          ON discovery_observations(is_current, observed_at_ms DESC, file_location_id);
        CREATE INDEX IF NOT EXISTS idx_vault_copies_sha_size
          ON vault_copies(sha256, byte_size);
        CREATE INDEX IF NOT EXISTS idx_video_keyframes_model_current_covering
          ON video_keyframes(is_current, model_id, file_location_id, id, content_sha256, timestamp_ms);
        CREATE INDEX IF NOT EXISTS idx_video_recovery_records_lookup
          ON video_recovery_records(source_location_id, source_content_sha256, decode_verified, status, created_at_ms DESC, id DESC, duration_ms);
      `)
    }
  }
]

/**
 * Checks if the database contains a schema version newer than supported,
 * WITHOUT performing any schema or journal mode mutations.
 */
export function checkSchemaCompatibility(db: DatabaseSync): void {
  const tableCheck = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations';")
    .get()

  if (tableCheck) {
    const versionRow = db
      .prepare('SELECT MAX(version) as max_version FROM schema_migrations;')
      .get() as { max_version: number | null } | undefined

    const currentVersion = versionRow?.max_version ?? 0
    if (currentVersion > CURRENT_SCHEMA_VERSION) {
      throw new UnsupportedSchemaVersionError(currentVersion, CURRENT_SCHEMA_VERSION)
    }
  }
}

export function runMigrations(db: DatabaseSync): void {
  // Pre-check schema compatibility before any mutation or journal mode pragma
  checkSchemaCompatibility(db)

  // Ensure foreign keys are active
  db.exec('PRAGMA foreign_keys = ON;')

  // Enable WAL mode for crash resilience and concurrency
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
  } catch {
    // In-memory or special test configurations may not support WAL
  }

  // Create migrations table if not present
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    );
  `)

  // Check highest applied version
  const checkStmt = db.prepare('SELECT MAX(version) as max_version FROM schema_migrations;')
  const row = checkStmt.get() as { max_version: number | null } | undefined
  const currentVersion = row?.max_version ?? 0

  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(currentVersion, CURRENT_SCHEMA_VERSION)
  }

  // Apply any pending migrations in strict ascending order
  const pendingMigrations = MIGRATIONS.filter((m) => m.version > currentVersion).sort(
    (a, b) => a.version - b.version
  )

  for (const migration of pendingMigrations) {
    db.exec('PRAGMA foreign_keys = OFF;')
    db.exec('BEGIN TRANSACTION;')
    try {
      migration.up(db)
      const recordStmt = db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);'
      )
      recordStmt.run(migration.version, migration.name, Date.now())
      db.exec('COMMIT;')
    } catch (error) {
      try {
        db.exec('ROLLBACK;')
      } catch {
        // Rollback attempt
      }
      throw new MigrationError(migration.version, (error as Error).message)
    } finally {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }
}
