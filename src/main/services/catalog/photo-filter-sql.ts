/**
 * Personal Vault — Shared Photo SQL Filter Builder
 *
 * Constructs parameterized SQL WHERE clauses and technical-metadata JOINs
 * for Stage 5B review annotations/collections and Stage 6C technical metadata.
 * Shared by CatalogDatabase.queryFileLocations and SemanticSearchRepository.
 */

import type { SQLInputValue } from 'node:sqlite'
import type { QueryFileLocationsOptions } from './types'
import { METADATA_PARSER_RECIPE_VERSION } from '../metadata/types'
import { escapeSqlLike } from './document-snapshot-query'

export interface PhotoFilterSqlClauses {
  readonly conditions: string[]
  readonly params: SQLInputValue[]
  readonly techMetaJoinClause: string
  readonly joinParams: SQLInputValue[]
  readonly needsHashJoin: boolean
}

/**
 * Constructs shared SQL WHERE filter conditions and joins for Stage 5B
 * ratings/flags/collections and Stage 6C technical metadata.
 */
export function buildPhotoFilterClauses(options: QueryFileLocationsOptions): PhotoFilterSqlClauses {
  const conditions: string[] = []
  const params: SQLInputValue[] = []
  let needsHashJoin = false

  if (typeof options.sourceId === 'number') {
    conditions.push('f.source_id = ?')
    params.push(options.sourceId)
  }

  if (options.category) {
    conditions.push('f.category = ?')
    params.push(options.category)
  }

  if (options.mediaKindFilter && options.mediaKindFilter !== 'all') {
    conditions.push('f.media_kind = ?')
    params.push(options.mediaKindFilter)
  }

  if (typeof options.hasActiveHash === 'boolean') {
    needsHashJoin = true
    if (options.hasActiveHash) {
      conditions.push('h.sha256 IS NOT NULL')
    } else {
      conditions.push('h.sha256 IS NULL')
    }
  }

  if (options.sha256) {
    needsHashJoin = true
    conditions.push('h.sha256 = ?')
    params.push(options.sha256.toLowerCase())
  }

  if (options.noSubjectResults) conditions.push('0')
  if (options.excludeOtherDogs && options.subjectIds?.length) {
    needsHashJoin = true
    conditions.push(`NOT EXISTS (SELECT 1 FROM identity_observations dog
      LEFT JOIN identities dog_id ON dog_id.id = dog.identity_id
      WHERE dog.file_location_id = f.id AND dog.is_active = 1
      AND (dog.content_sha256 IS NULL OR h.sha256 IS NULL OR dog.content_sha256 = h.sha256)
      AND (dog.discovery_observation_id IS NULL OR dog.discovery_observation_id = d.id OR (dog.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND dog.content_sha256 = h.sha256))
      AND COALESCE(
        CASE WHEN dog.assignment_state IN ('confirmed', 'auto_matched') THEN dog_id.species ELSE NULL END,
        dog.species
      ) = 'dog'
      AND (dog.identity_id IS NULL OR dog.assignment_state NOT IN ('confirmed', 'auto_matched')
      OR dog.identity_id NOT IN (${options.subjectIds.map(() => '?').join(',')})))`)
    params.push(...options.subjectIds)
  }
  if (options.excludeOtherSubjects && options.subjectIds?.length) {
    needsHashJoin = true
    conditions.push(`NOT EXISTS (SELECT 1 FROM identity_observations other_obs
      WHERE other_obs.file_location_id = f.id AND other_obs.is_active = 1
      AND (other_obs.content_sha256 IS NULL OR h.sha256 IS NULL OR other_obs.content_sha256 = h.sha256)
      AND (other_obs.discovery_observation_id IS NULL OR other_obs.discovery_observation_id = d.id OR (other_obs.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND other_obs.content_sha256 = h.sha256))
      AND (other_obs.identity_id IS NULL
        OR other_obs.assignment_state NOT IN ('confirmed', 'auto_matched')
        OR other_obs.identity_id NOT IN (${options.subjectIds.map(() => '?').join(',')})))`)
    params.push(...options.subjectIds)
  }
  for (const excludedId of options.excludeSubjectIds ?? []) {
    needsHashJoin = true
    conditions.push(`NOT EXISTS (SELECT 1 FROM identity_observations ex_obs
      JOIN identities ex_person ON ex_person.id = ex_obs.identity_id
      WHERE ex_obs.file_location_id = f.id AND ex_obs.identity_id = ? AND ex_obs.is_active = 1
      AND (ex_obs.content_sha256 IS NULL OR h.sha256 IS NULL OR ex_obs.content_sha256 = h.sha256)
      AND (ex_obs.discovery_observation_id IS NULL OR ex_obs.discovery_observation_id = d.id OR (ex_obs.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND ex_obs.content_sha256 = h.sha256))
      AND ex_obs.assignment_state IN ('confirmed','auto_matched')
      AND ex_person.is_named = 1 AND ex_person.is_hidden = 0 AND ex_person.is_ignored_unknown = 0
      AND ex_person.merged_into_identity_id IS NULL)`)
    params.push(excludedId)
  }
  if (options.subjectAge && (options.subjectAge.from || options.subjectAge.until)) {
    const ageBounds: string[] = []
    const ageParams: SQLInputValue[] = []
    if (options.subjectAge.from) {
      ageBounds.push('COALESCE(ad.date_from,md.capture_calendar_date)>=?')
      ageParams.push(options.subjectAge.from)
    }
    if (options.subjectAge.until) {
      ageBounds.push('COALESCE(ad.date_from,md.capture_calendar_date)<?')
      ageParams.push(options.subjectAge.until)
    }
    conditions.push(`EXISTS (SELECT 1 FROM (SELECT 1) seed
      LEFT JOIN photo_user_date_annotations ad ON ad.file_location_id=f.id
      LEFT JOIN photo_technical_metadata md ON md.id=(
        SELECT t.id FROM photo_technical_metadata t WHERE t.file_location_id=f.id AND t.is_current=1
        ORDER BY t.parser_recipe_version DESC,t.id DESC LIMIT 1)
      WHERE (ad.date_precision IS NULL OR ad.date_precision='exact')
      AND length(COALESCE(ad.date_from,md.capture_calendar_date))=10
      AND ${ageBounds.join(' AND ')})`)
    params.push(...ageParams)
  }
  for (const id of options.subjectIds ?? []) {
    needsHashJoin = true
    conditions.push(`EXISTS (SELECT 1 FROM identity_observations obs
      JOIN identities person ON person.id = obs.identity_id
      WHERE obs.file_location_id = f.id AND obs.identity_id = ? AND obs.is_active = 1
      AND (obs.content_sha256 IS NULL OR h.sha256 IS NULL OR obs.content_sha256 = h.sha256)
      AND (obs.discovery_observation_id IS NULL OR obs.discovery_observation_id = d.id OR (obs.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND obs.content_sha256 = h.sha256))
      AND obs.assignment_state IN ('confirmed','auto_matched')
      AND person.is_named = 1 AND person.is_hidden = 0 AND person.is_ignored_unknown = 0
      AND person.merged_into_identity_id IS NULL)`)
    params.push(id)
  }

  if (options.filenameQuery !== undefined) {
    const trimmed = options.filenameQuery.trim()
    if (trimmed.length > 0) {
      conditions.push("LOWER(f.file_name) LIKE ? ESCAPE '\\'")
      params.push(`%${escapeSqlLike(trimmed.toLowerCase())}%`)
    }
  }

  if (typeof options.excludeFileLocationId === 'number') {
    conditions.push('f.id != ?')
    params.push(options.excludeFileLocationId)
  }

  if (options.onlyFavorites) {
    conditions.push(
      'EXISTS (SELECT 1 FROM photo_favorites pf WHERE pf.file_location_id = f.id AND pf.is_current = 1 AND pf.is_favorite = 1)'
    )
  }

  if (options.ratingFilter && options.ratingFilter !== 'all') {
    if (options.ratingFilter === 'unrated') {
      conditions.push('(a.rating IS NULL OR a.id IS NULL)')
    } else if (options.ratingFilter === '1') {
      conditions.push('a.rating >= 1')
    } else if (options.ratingFilter === '2') {
      conditions.push('a.rating >= 2')
    } else if (options.ratingFilter === '3') {
      conditions.push('a.rating >= 3')
    } else if (options.ratingFilter === '4') {
      conditions.push('a.rating >= 4')
    } else if (options.ratingFilter === '5') {
      conditions.push('a.rating = 5')
    }
  }

  if (options.flagFilter && options.flagFilter !== 'all') {
    if (options.flagFilter === 'none') {
      conditions.push("(a.flag = 'none' OR a.flag IS NULL OR a.id IS NULL)")
    } else if (options.flagFilter === 'pick') {
      conditions.push("a.flag = 'pick'")
    } else if (options.flagFilter === 'reject') {
      conditions.push("a.flag = 'reject'")
    }
  }

  if (typeof options.collectionId === 'number') {
    needsHashJoin = true
    conditions.push(`
        EXISTS (
          SELECT 1 FROM collection_memberships cm
          WHERE cm.file_location_id = f.id AND cm.collection_id = ? AND cm.is_current = 1
            AND (cm.discovery_observation_id = d.id OR (cm.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND cm.content_sha256 = h.sha256))
        )
      `)
    params.push(options.collectionId)
  }

  // Stage 6C + metadata-aware search: SQL-backed technical metadata, recurring dates, GPS/places & file-type filters (combined with AND before pagination)
  const hasDateRange = Boolean(options.captureDateFrom || options.captureDateTo)
  const hasRecurringDate =
    typeof options.captureMonth === 'number' || typeof options.captureDay === 'number'
  const hasDateFilter = Boolean(
    hasDateRange || hasRecurringDate || options.includeUnknownCaptureDate
  )
  const hasGpsBounds = Boolean(options.gpsBounds)
  const hasUserPlaceFilter =
    typeof options.userPlaceId === 'number' ||
    Boolean(options.userPlaceLabel && options.userPlaceLabel.trim().length > 0)
  const hasCameraFilter = Boolean(options.cameraNormalized || options.onlyUnknownCamera)
  const hasLensFilter = Boolean(options.lensNormalized || options.onlyUnknownLens)
  const hasMinDimensions =
    typeof options.minWidthPx === 'number' || typeof options.minHeightPx === 'number'
  const hasDimensionFilter = Boolean(hasMinDimensions || options.includeUnknownDimensions)
  const fileTypeBasis = options.fileTypeBasis ?? 'detected_format'
  const hasDetectedFormatFilter =
    fileTypeBasis === 'detected_format' &&
    Boolean(options.fileTypeValue || options.onlyUnknownDetectedFormat)
  const hasExtensionFilter =
    fileTypeBasis === 'filename_extension' && Boolean(options.fileTypeValue)

  const needsTechMetaJoin =
    hasDateFilter ||
    hasGpsBounds ||
    hasCameraFilter ||
    hasLensFilter ||
    hasDimensionFilter ||
    hasDetectedFormatFilter

  const joinParams: SQLInputValue[] = []
  let techMetaJoinClause = ''
  if (needsTechMetaJoin) {
    const recipeVersion = options.parserRecipeVersion ?? METADATA_PARSER_RECIPE_VERSION
    techMetaJoinClause = `
        LEFT JOIN photo_technical_metadata tm
          ON tm.file_location_id = f.id
         AND tm.is_current = 1
         AND tm.parser_recipe_version = ?
         AND tm.discovery_observation_id = d.id
        ${
          hasDateFilter
            ? 'LEFT JOIN photo_user_date_annotations uda_flt ON uda_flt.file_location_id = f.id'
            : ''
        }
      `
    joinParams.push(recipeVersion)
  }

  if (hasDateFilter) {
    const effectiveCaptureDateExpr = `CASE WHEN uda_flt.date_precision = 'unreliable_exif' THEN uda_flt.date_from WHEN uda_flt.date_precision = 'exact' THEN uda_flt.date_from ELSE tm.capture_calendar_date END`
    const hasExactUserDate = `(uda_flt.date_precision = 'exact' AND uda_flt.date_from IS NOT NULL)`
    const knownDateParts: string[] = [
      `(${hasExactUserDate} OR tm.extraction_status IN ('extracted', 'no_metadata'))`
    ]
    const knownDateParams: SQLInputValue[] = []

    if (hasDateRange) {
      knownDateParts.push(`(${effectiveCaptureDateExpr}) IS NOT NULL`)
      if (options.captureDateFrom) {
        knownDateParts.push(`(${effectiveCaptureDateExpr}) >= ?`)
        knownDateParams.push(options.captureDateFrom)
      }
      if (options.captureDateTo) {
        knownDateParts.push(`(${effectiveCaptureDateExpr}) <= ?`)
        knownDateParams.push(options.captureDateTo)
      }
    }

    if (hasRecurringDate) {
      if (typeof options.captureMonth === 'number') {
        knownDateParts.push(
          `(CASE WHEN ${hasExactUserDate} THEN CAST(substr(uda_flt.date_from, 6, 2) AS INTEGER) WHEN uda_flt.date_precision = 'unreliable_exif' THEN NULL ELSE tm.capture_month END) = ?`
        )
        knownDateParams.push(options.captureMonth)
      }
      if (typeof options.captureDay === 'number') {
        knownDateParts.push(
          `(CASE WHEN ${hasExactUserDate} THEN CAST(substr(uda_flt.date_from, 9, 2) AS INTEGER) WHEN uda_flt.date_precision = 'unreliable_exif' THEN NULL ELSE tm.capture_day END) = ?`
        )
        knownDateParams.push(options.captureDay)
      }
    }

    if ((hasDateRange || hasRecurringDate) && options.includeUnknownCaptureDate) {
      conditions.push(
        `((${knownDateParts.join(' AND ')}) OR (tm.extraction_status IN ('extracted', 'no_metadata') AND (${effectiveCaptureDateExpr}) IS NULL))`
      )
      params.push(...knownDateParams)
    } else if (hasDateRange || hasRecurringDate) {
      conditions.push(...knownDateParts)
      params.push(...knownDateParams)
    } else if (options.includeUnknownCaptureDate) {
      conditions.push("tm.extraction_status IN ('extracted', 'no_metadata')")
      conditions.push(`(${effectiveCaptureDateExpr}) IS NULL`)
    }
  }

  if (hasGpsBounds || hasUserPlaceFilter) {
    const placeBranches: string[] = []
    if (options.gpsBounds) {
      const { minLat, maxLat, minLon, maxLon } = options.gpsBounds
      const lonClause =
        minLon <= maxLon
          ? 'tm.gps_longitude >= ? AND tm.gps_longitude <= ?'
          : '(tm.gps_longitude >= ? OR tm.gps_longitude <= ?)'
      placeBranches.push(
        `(tm.extraction_status IN ('extracted', 'no_metadata') AND tm.gps_status = 'present' AND tm.gps_latitude IS NOT NULL AND tm.gps_longitude IS NOT NULL AND tm.gps_latitude >= ? AND tm.gps_latitude <= ? AND ${lonClause})`
      )
      params.push(minLat, maxLat, minLon, maxLon)
    }
    if (hasUserPlaceFilter) {
      const userPlaceConds: string[] = []
      if (typeof options.userPlaceId === 'number') {
        userPlaceConds.push('pup.place_id = ?')
        params.push(options.userPlaceId)
      }
      if (options.userPlaceLabel && options.userPlaceLabel.trim().length > 0) {
        userPlaceConds.push('pup.normalized_label = ?')
        params.push(options.userPlaceLabel.trim().toLowerCase())
      }
      placeBranches.push(
        `EXISTS (SELECT 1 FROM photo_user_places pup WHERE pup.file_location_id = f.id AND (${userPlaceConds.join(' OR ')}))`
      )
    }
    conditions.push(`(${placeBranches.join(' OR ')})`)
  }

  if (hasCameraFilter) {
    if (options.onlyUnknownCamera) {
      conditions.push("tm.extraction_status IN ('extracted', 'no_metadata')")
      conditions.push('tm.camera_normalized IS NULL')
    } else if (options.cameraNormalized) {
      conditions.push("tm.extraction_status IN ('extracted', 'no_metadata')")
      conditions.push('tm.camera_normalized = ?')
      params.push(options.cameraNormalized.trim().toLowerCase())
    }
  }

  if (hasLensFilter) {
    if (options.onlyUnknownLens) {
      conditions.push("tm.extraction_status IN ('extracted', 'no_metadata')")
      conditions.push('tm.lens_normalized IS NULL')
    } else if (options.lensNormalized) {
      conditions.push("tm.extraction_status IN ('extracted', 'no_metadata')")
      conditions.push('tm.lens_normalized = ?')
      params.push(options.lensNormalized.trim().toLowerCase())
    }
  }

  if (hasDimensionFilter) {
    if (hasMinDimensions && options.includeUnknownDimensions) {
      const knownSub: string[] = [
        "tm.extraction_status IN ('extracted', 'no_metadata')",
        'tm.display_width_px IS NOT NULL',
        'tm.display_height_px IS NOT NULL'
      ]
      if (typeof options.minWidthPx === 'number') {
        knownSub.push('tm.display_width_px >= ?')
        params.push(options.minWidthPx)
      }
      if (typeof options.minHeightPx === 'number') {
        knownSub.push('tm.display_height_px >= ?')
        params.push(options.minHeightPx)
      }
      conditions.push(
        `((${knownSub.join(' AND ')}) OR (tm.extraction_status IN ('extracted', 'no_metadata', 'unsupported', 'failed') AND (tm.display_width_px IS NULL OR tm.display_height_px IS NULL)))`
      )
    } else if (hasMinDimensions) {
      conditions.push("tm.extraction_status IN ('extracted', 'no_metadata')")
      conditions.push('tm.display_width_px IS NOT NULL')
      conditions.push('tm.display_height_px IS NOT NULL')
      if (typeof options.minWidthPx === 'number') {
        conditions.push('tm.display_width_px >= ?')
        params.push(options.minWidthPx)
      }
      if (typeof options.minHeightPx === 'number') {
        conditions.push('tm.display_height_px >= ?')
        params.push(options.minHeightPx)
      }
    } else if (options.includeUnknownDimensions) {
      conditions.push(
        "tm.extraction_status IN ('extracted', 'no_metadata', 'unsupported', 'failed')"
      )
      conditions.push('(tm.display_width_px IS NULL OR tm.display_height_px IS NULL)')
    }
  }

  if (hasExtensionFilter && options.fileTypeValue) {
    const trimmedExt = options.fileTypeValue.trim().toLowerCase()
    const normExt = trimmedExt.startsWith('.') ? trimmedExt : `.${trimmedExt}`
    conditions.push('LOWER(f.extension) = ?')
    params.push(normExt)
  } else if (hasDetectedFormatFilter) {
    if (options.onlyUnknownDetectedFormat) {
      conditions.push(
        "tm.extraction_status IN ('extracted', 'no_metadata', 'unsupported', 'failed')"
      )
      conditions.push('tm.detected_format IS NULL')
    } else if (options.fileTypeValue) {
      conditions.push(
        "tm.extraction_status IN ('extracted', 'no_metadata', 'unsupported', 'failed')"
      )
      conditions.push('tm.detected_format = ?')
      params.push(options.fileTypeValue.trim().toLowerCase())
    }
  }

  return { conditions, params, techMetaJoinClause, joinParams, needsHashJoin }
}
