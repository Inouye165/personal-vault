import { existsSync } from 'node:fs'
import type { CatalogDatabase } from '../catalog/database'
import type { PhotoItem } from '../../../shared/validation/ipc-schemas'
import { CURRENT_IDENTITY_OBSERVATION_O_SQL } from '../people/identity-observation-policy'
import {
  buildHomeTechMetaJoin,
  generateDeterministicMemories,
  HOME_EFFECTIVE_DATE_EXPR,
  loadCatalogPhotoItemsByIds,
  queryMemoryPhotos
} from './memories'
import type {
  HomeBackupStatusDto,
  HomeGetMemoryPhotosRequest,
  HomeGetMemoryPhotosResponse,
  HomeLibraryState,
  HomeMediaSort,
  HomeOverviewResponse,
  HomeSecondaryResponse,
  HomeSuggestionDto
} from '../../../shared/validation/home-ipc-schemas'

export interface HomeServiceDeps {
  readonly catalog: CatalogDatabase
  readonly isPeopleModelReady?: () => boolean
  readonly isPeopleRecognitionEnabled?: () => boolean
  readonly isSearchModelReady?: () => boolean
  readonly formatShortDate?: (ms: number) => string
}

interface MediaCandidateMeta {
  readonly fileLocationId: number
  readonly activeHash: string | null
  readonly captureUtcEpochMs: number | null
}

function defaultShortDate(ms: number): string {
  const d = new Date(ms)
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December'
  ]
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`
}

function deduplicateForHomePresentation(
  candidates: readonly MediaCandidateMeta[],
  collapseBursts: boolean,
  maxItems: number
): number[] {
  const selectedIds: number[] = []
  const seenHashes = new Set<string>()
  let lastBurstEpochMs: number | null = null

  for (const cand of candidates) {
    if (cand.activeHash) {
      if (seenHashes.has(cand.activeHash)) continue
      seenHashes.add(cand.activeHash)
    }

    if (
      collapseBursts &&
      cand.captureUtcEpochMs !== null &&
      lastBurstEpochMs !== null &&
      Math.abs(lastBurstEpochMs - cand.captureUtcEpochMs) <= 2000
    ) {
      continue
    }

    selectedIds.push(cand.fileLocationId)
    if (cand.captureUtcEpochMs !== null) {
      lastBurstEpochMs = cand.captureUtcEpochMs
    }
    if (selectedIds.length >= maxItems) break
  }

  return selectedIds
}

export class HomeService {
  private readonly catalog: CatalogDatabase
  private readonly isPeopleModelReady: () => boolean
  private readonly isPeopleRecognitionEnabled: () => boolean
  private readonly formatShortDate: (ms: number) => string

  public constructor(deps: HomeServiceDeps) {
    this.catalog = deps.catalog
    this.isPeopleModelReady = deps.isPeopleModelReady ?? (() => false)
    this.isPeopleRecognitionEnabled = deps.isPeopleRecognitionEnabled ?? (() => false)
    this.formatShortDate = deps.formatShortDate ?? defaultShortDate
  }

  private computeBackupStatus(nowMs: number, catalogedItemCount: number): HomeBackupStatusDto {
    const db = this.catalog.getRawDb()
    const backupRepo = this.catalog.getBackupRepository()

    const verifiedRow = db
      .prepare(
        `
        SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM vault_copies vc
              JOIN vaults v ON v.vault_id = vc.vault_id AND v.is_active = 1
              WHERE vc.sha256 = h.sha256 AND vc.byte_size = d.byte_size
            ) THEN f.id
          END) as vault_covered_count,
          MAX(vc_all.verified_at_ms) as latest_vault_verified_at_ms
        FROM file_locations f
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN vault_copies vc_all ON vc_all.sha256 = h.sha256 AND vc_all.byte_size = d.byte_size
        WHERE f.category IN ('photo', 'document');
      `
      )
      .get() as
      { vault_covered_count: number; latest_vault_verified_at_ms: number | null } | undefined

    const verifiedVaultCopyCount = Number(verifiedRow?.vault_covered_count ?? 0)
    const destinations = backupRepo.listDestinations({ enabledOnly: true })
    const hasConfiguredDestination = destinations.length > 0
    const recentJobs = backupRepo.listJobs({ limit: 5 }).items
    const activeJob = recentJobs.find((j) => j.status === 'running' || j.status === 'capturing')
    const latestJob = recentJobs[0] ?? null

    const verifiedDestinations = destinations.filter((d) => d.lastVerifiedAtMs !== null)
    const lastVerifiedAtMs =
      verifiedDestinations.reduce<number | null>(
        (max, d) =>
          d.lastVerifiedAtMs && (!max || d.lastVerifiedAtMs > max) ? d.lastVerifiedAtMs : max,
        null
      ) ?? null

    const backedUpRow =
      lastVerifiedAtMs !== null
        ? (db
            .prepare(
              `
              SELECT COUNT(DISTINCT f.id) as backed_up_count
              FROM file_locations f
              JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
              JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
              JOIN vault_copies vc ON vc.sha256 = h.sha256 AND vc.byte_size = d.byte_size
              JOIN vaults v ON v.vault_id = vc.vault_id AND v.is_active = 1
              WHERE vc.verified_at_ms <= ?;
            `
            )
            .get(lastVerifiedAtMs) as { backed_up_count: number } | undefined)
        : undefined
    const backedUpVaultCopyCount = Number(backedUpRow?.backed_up_count ?? 0)
    const unprotectedItemCount = Math.max(0, catalogedItemCount - backedUpVaultCopyCount)

    if (activeJob) {
      const pct =
        activeJob.totalStoredBytes > 0
          ? Math.min(
              100,
              Math.round((activeJob.transferredBytes / activeJob.totalStoredBytes) * 100)
            )
          : activeJob.totalObjectCount > 0
            ? Math.min(
                100,
                Math.round((activeJob.completedObjectCount / activeJob.totalObjectCount) * 100)
              )
            : null
      return {
        state: 'in_progress',
        headline: 'Backup in progress',
        detail:
          pct !== null
            ? `${pct}% uploaded across your library backup.`
            : 'Uploading and verifying your encrypted backup snapshot.',
        actionLabel: 'View backup',
        catalogedItemCount,
        verifiedVaultCopyCount,
        backedUpVaultCopyCount,
        unprotectedItemCount,
        lastVerifiedAtMs,
        hasConfiguredDestination,
        activeJobProgressText: pct !== null ? `${pct}%` : 'Running'
      }
    }

    if (
      latestJob &&
      (latestJob.status === 'failed' ||
        latestJob.status === 'interrupted' ||
        latestJob.status === 'paused' ||
        latestJob.status === 'queued_destination_unavailable' ||
        latestJob.status === 'cancelled')
    ) {
      const headlineByStatus: Record<string, string> = {
        paused: 'Backup paused',
        queued_destination_unavailable: 'Backup waiting for destination',
        cancelled: 'Backup cancelled',
        interrupted: 'Backup needs attention',
        failed: 'Backup needs attention'
      }
      const actionByStatus: Record<string, string> = {
        paused: 'Resume backup',
        queued_destination_unavailable: 'Reconnect backup destination',
        cancelled: 'Open Backup & Restore',
        interrupted: 'Review backup',
        failed: 'Review backup'
      }
      const rawErr = latestJob.errorMessage?.trim() ?? ''
      const plainDetail = (() => {
        if (latestJob.status === 'paused') {
          return 'This backup is paused. Open Backup & Restore to resume when you are ready.'
        }
        if (latestJob.status === 'queued_destination_unavailable') {
          return 'Your backup destination is unavailable right now. Reconnect it and open Backup & Restore.'
        }
        if (latestJob.status === 'cancelled') {
          return 'The most recent backup was cancelled before it finished. Open Backup & Restore to start a new backup.'
        }
        if (/ENOSPC|no space left|disk full/i.test(rawErr)) {
          return 'Your backup drive is full. Free up space or choose another destination in Backup & Restore.'
        }
        if (/EACCES|EPERM|permission denied|access denied/i.test(rawErr)) {
          return 'Personal Vault does not have permission to write to your backup destination. Check folder permissions in Backup & Restore.'
        }
        if (/EROFS|read-only/i.test(rawErr)) {
          return 'Your backup destination is read-only. Choose a writable folder or drive in Backup & Restore.'
        }
        if (/ENOENT|no such file|not found|unavailable|disconnected/i.test(rawErr)) {
          return 'Your backup destination could not be reached. Reconnect it and open Backup & Restore.'
        }
        if (/EBUSY|SQLITE_BUSY|database is locked/i.test(rawErr)) {
          return 'Your library or backup drive was busy. Wait a moment and try again in Backup & Restore.'
        }
        if (
          rawErr &&
          !/[A-Za-z]:[\\/]|\\\\|\/[a-z0-9_.-]+\/|\b(SQLITE_[A-Z_]+|E[A-Z]{3,}|Error:|TypeError|ReferenceError)\b/i.test(
            rawErr
          )
        ) {
          return rawErr
        }
        return 'The most recent backup did not finish cleanly. Open Backup & Restore to resume or check your destination.'
      })()
      return {
        state: 'needs_attention',
        headline:
          latestJob.status === 'failed' || latestJob.status === 'interrupted'
            ? 'Your backup needs attention'
            : (headlineByStatus[latestJob.status] ?? 'Your backup needs attention'),
        detail: plainDetail,
        actionLabel: actionByStatus[latestJob.status] ?? 'Review backup',
        catalogedItemCount,
        verifiedVaultCopyCount,
        backedUpVaultCopyCount,
        unprotectedItemCount,
        lastVerifiedAtMs,
        hasConfiguredDestination,
        activeJobProgressText: null
      }
    }

    if (catalogedItemCount > 0 && verifiedVaultCopyCount === 0) {
      return {
        state: 'catalog_only_warning',
        headline: 'Set up a backup',
        detail:
          'Your original files stay unchanged, and are not copied into a managed vault or backed up yet.',
        actionLabel: hasConfiguredDestination ? 'Back up now' : 'Set up a backup',
        catalogedItemCount,
        verifiedVaultCopyCount: 0,
        backedUpVaultCopyCount: 0,
        unprotectedItemCount: catalogedItemCount,
        lastVerifiedAtMs,
        hasConfiguredDestination,
        activeJobProgressText: null
      }
    }

    if (!hasConfiguredDestination) {
      return {
        state: 'not_configured',
        headline: 'Set up a backup',
        detail:
          catalogedItemCount > 0
            ? 'Choose a drive or destination to keep an extra verified copy of your library.'
            : 'Choose an external drive or cloud destination to protect your library.',
        actionLabel: 'Set up a backup',
        catalogedItemCount,
        verifiedVaultCopyCount,
        backedUpVaultCopyCount: 0,
        unprotectedItemCount: catalogedItemCount,
        lastVerifiedAtMs: null,
        hasConfiguredDestination: false,
        activeJobProgressText: null
      }
    }

    if (catalogedItemCount === 0 && verifiedDestinations.length > 0) {
      return {
        state: 'not_configured',
        headline: 'Backup destination ready',
        detail: 'Add photos or documents to your library before running a backup.',
        actionLabel: 'Backup & Restore',
        catalogedItemCount: 0,
        verifiedVaultCopyCount: 0,
        backedUpVaultCopyCount: 0,
        unprotectedItemCount: 0,
        lastVerifiedAtMs,
        hasConfiguredDestination: true,
        activeJobProgressText: null
      }
    }

    if (
      unprotectedItemCount > 0 ||
      lastVerifiedAtMs === null ||
      verifiedDestinations.length < destinations.length
    ) {
      return {
        state: 'partial_unprotected',
        headline:
          unprotectedItemCount > 0
            ? 'New files are waiting for backup'
            : 'Backup destination ready — verification needed',
        detail:
          lastVerifiedAtMs !== null
            ? `${backedUpVaultCopyCount} of ${catalogedItemCount} items covered by verified backup (${this.formatShortDate(lastVerifiedAtMs)}).`
            : 'Run a backup to verify your vault copies on this destination.',
        actionLabel: 'Back up now',
        catalogedItemCount,
        verifiedVaultCopyCount,
        backedUpVaultCopyCount,
        unprotectedItemCount,
        lastVerifiedAtMs,
        hasConfiguredDestination: true,
        activeJobProgressText: null
      }
    }

    const sameDay =
      new Date(nowMs).toISOString().slice(0, 10) ===
      new Date(lastVerifiedAtMs).toISOString().slice(0, 10)

    return {
      state: 'protected',
      headline: sameDay
        ? 'Backed up today'
        : `Last backed up ${this.formatShortDate(lastVerifiedAtMs)}`,
      detail: `All ${catalogedItemCount} cataloged ${catalogedItemCount === 1 ? 'item matches' : 'items match'} verified vault copies in your backup.`,
      actionLabel: 'Backup & Restore',
      catalogedItemCount,
      verifiedVaultCopyCount,
      backedUpVaultCopyCount,
      unprotectedItemCount: 0,
      lastVerifiedAtMs,
      hasConfiguredDestination: true,
      activeJobProgressText: null
    }
  }

  public async getOverview(params?: {
    readonly nowMs?: number
    readonly mediaSort?: HomeMediaSort
  }): Promise<HomeOverviewResponse> {
    const nowMs = params?.nowMs ?? Date.now()
    const mediaSort: HomeMediaSort = params?.mediaSort ?? 'recently_added'
    const db = this.catalog.getRawDb()

    const sourceRows = db
      .prepare('SELECT id, root_path, source_kind FROM sources ORDER BY id ASC;')
      .all() as Array<{ id: number; root_path: string; source_kind: string }>

    const userSources = sourceRows.filter((s) => s.source_kind === 'user')
    const unavailableSources = userSources
      .filter((s) => !existsSync(s.root_path))
      .map((s) => s.root_path)

    const readOnlyVaultRow = db
      .prepare('SELECT 1 FROM vaults WHERE is_read_only = 1 LIMIT 1;')
      .get()
    const isRecoveredCatalog =
      sourceRows.some((s) => s.source_kind === 'recovery_manifest') || Boolean(readOnlyVaultRow)

    const activeScanRow = db
      .prepare("SELECT 1 FROM scan_jobs WHERE status IN ('running', 'queued') LIMIT 1;")
      .get()
    const isScanning = Boolean(activeScanRow)

    const totalRow = db
      .prepare(
        `
        SELECT
          COUNT(*) as all_count,
          SUM(CASE WHEN category = 'photo' THEN 1 ELSE 0 END) as media_count
        FROM file_locations;
      `
      )
      .get() as { all_count: number; media_count: number | null }

    const itemCount = Number(totalRow?.all_count ?? 0)
    const totalMediaCount = Number(totalRow?.media_count ?? 0)

    const backupStatus = this.computeBackupStatus(nowMs, itemCount)

    let libraryState: HomeLibraryState
    if (isRecoveredCatalog) {
      libraryState = 'recovered'
    } else if (itemCount === 0 && !isScanning && sourceRows.length === 0) {
      libraryState = 'empty'
    } else if (itemCount === 0 && !isScanning && unavailableSources.length === 0) {
      libraryState = 'empty'
    } else if (unavailableSources.length > 0) {
      libraryState = 'unavailable_sources'
    } else if (isScanning) {
      libraryState = 'scanning'
    } else if (itemCount > 0 && backupStatus.verifiedVaultCopyCount === 0) {
      libraryState = 'catalog_only'
    } else {
      libraryState = 'populated'
    }

    // Recent dated media (capture date from EXIF/user annotation ONLY, never mtime/birthtime)
    const datedCandidates = db
      .prepare(
        `
        SELECT
          f.id as file_location_id,
          h.sha256 as active_hash,
          tm.capture_utc_epoch_ms as capture_utc_epoch_ms
        FROM file_locations f
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
        ${buildHomeTechMetaJoin('tm', 'f.id')}
        WHERE f.category = 'photo'
          AND (${HOME_EFFECTIVE_DATE_EXPR}) IS NOT NULL
        ORDER BY ${HOME_EFFECTIVE_DATE_EXPR} DESC, COALESCE(tm.capture_utc_epoch_ms, 0) DESC, f.id ASC
        LIMIT 60;
      `
      )
      .all() as Array<{
      file_location_id: number
      active_hash: string | null
      capture_utc_epoch_ms: number | null
    }>

    const selectedDatedIds = deduplicateForHomePresentation(
      datedCandidates.map((r) => ({
        fileLocationId: Number(r.file_location_id),
        activeHash: r.active_hash,
        captureUtcEpochMs:
          r.capture_utc_epoch_ms !== null && r.capture_utc_epoch_ms !== undefined
            ? Number(r.capture_utc_epoch_ms)
            : null
      })),
      true,
      24
    )
    const datedItems: PhotoItem[] = loadCatalogPhotoItemsByIds(this.catalog, selectedDatedIds)

    // Recently added items (explicitly keyed by catalog observation timestamp d.observed_at_ms)
    const addedCandidates = db
      .prepare(
        `
        SELECT
          f.id as file_location_id,
          h.sha256 as active_hash
        FROM file_locations f
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        WHERE f.category = 'photo'
        ORDER BY d.observed_at_ms DESC, f.id ASC
        LIMIT 40;
      `
      )
      .all() as Array<{ file_location_id: number; active_hash: string | null }>

    const selectedAddedIds = deduplicateForHomePresentation(
      addedCandidates.map((r) => ({
        fileLocationId: Number(r.file_location_id),
        activeHash: r.active_hash,
        captureUtcEpochMs: null
      })),
      false,
      36
    )
    const recentlyAddedItems: PhotoItem[] = loadCatalogPhotoItemsByIds(
      this.catalog,
      selectedAddedIds
    )

    // Unified Home media grid (photos & videos together, deduplicated, never hides undated items)
    const unifiedCandidates = db
      .prepare(
        mediaSort === 'date_taken'
          ? `
        SELECT
          f.id as file_location_id,
          h.sha256 as active_hash,
          tm.capture_utc_epoch_ms as capture_utc_epoch_ms
        FROM file_locations f
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
        ${buildHomeTechMetaJoin('tm', 'f.id')}
        WHERE f.category = 'photo'
        ORDER BY
          CASE WHEN (${HOME_EFFECTIVE_DATE_EXPR}) IS NULL THEN 1 ELSE 0 END ASC,
          ${HOME_EFFECTIVE_DATE_EXPR} DESC,
          COALESCE(tm.capture_utc_epoch_ms, 0) DESC,
          d.observed_at_ms DESC,
          f.id ASC
        LIMIT 80;
      `
          : `
        SELECT
          f.id as file_location_id,
          h.sha256 as active_hash,
          tm.capture_utc_epoch_ms as capture_utc_epoch_ms
        FROM file_locations f
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
        ${buildHomeTechMetaJoin('tm', 'f.id')}
        WHERE f.category = 'photo'
        ORDER BY d.observed_at_ms DESC, f.id ASC
        LIMIT 80;
      `
      )
      .all() as Array<{
      file_location_id: number
      active_hash: string | null
      capture_utc_epoch_ms: number | null
    }>
    const selectedUnifiedIds = deduplicateForHomePresentation(
      unifiedCandidates.map((r) => ({
        fileLocationId: Number(r.file_location_id),
        activeHash: r.active_hash,
        captureUtcEpochMs:
          r.capture_utc_epoch_ms !== null && r.capture_utc_epoch_ms !== undefined
            ? Number(r.capture_utc_epoch_ms)
            : null
      })),
      mediaSort === 'date_taken',
      36
    )
    const unifiedItems: PhotoItem[] = loadCatalogPhotoItemsByIds(this.catalog, selectedUnifiedIds)

    const unknownDateRow = db
      .prepare(
        `
        SELECT COUNT(*) as cnt
        FROM file_locations f
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
        ${buildHomeTechMetaJoin('tm', 'f.id')}
        WHERE f.category = 'photo'
          AND (${HOME_EFFECTIVE_DATE_EXPR}) IS NULL;
      `
      )
      .get() as { cnt: number }
    const unknownCaptureDateCount = Number(unknownDateRow?.cnt ?? 0)

    // People & Pets row summary
    const peopleRepo = this.catalog.getPeopleRepository()
    const namedIdentities = peopleRepo.listHomePeopleRow(16)
    const peopleCountsRow = db
      .prepare(
        `
        SELECT
          SUM(CASE WHEN is_named = 1 AND is_hidden = 0 AND is_ignored_unknown = 0 AND merged_into_identity_id IS NULL THEN 1 ELSE 0 END) as total_named,
          SUM(CASE WHEN is_named = 0 AND is_hidden = 0 AND is_ignored_unknown = 0 AND merged_into_identity_id IS NULL THEN 1 ELSE 0 END) as unnamed_groups
        FROM identities;
      `
      )
      .get() as { total_named: number | null; unnamed_groups: number | null }
    const reviewRow = db
      .prepare(
        `
        SELECT COUNT(*) as cnt
        FROM identity_observations o
        JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN identities i ON i.id = o.identity_id
        LEFT JOIN identities si ON si.id = o.suggested_identity_id
        WHERE o.is_active = 1
          AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
          AND o.assignment_state = 'needs_review'
          AND (o.identity_id IS NULL OR (i.is_hidden = 0 AND i.is_ignored_unknown = 0 AND i.merged_into_identity_id IS NULL))
          AND (o.suggested_identity_id IS NULL OR (si.is_hidden = 0 AND si.is_ignored_unknown = 0 AND si.merged_into_identity_id IS NULL));
      `
      )
      .get() as { cnt: number }

    const totalNamedCount = Number(peopleCountsRow?.total_named ?? 0)
    const unnamedGroupCount = Number(peopleCountsRow?.unnamed_groups ?? 0)
    const needsReviewCount = Number(reviewRow?.cnt ?? 0)
    const recognitionModelReady = this.isPeopleModelReady()
    const recognitionEnabled = this.isPeopleRecognitionEnabled()

    // Contextual suggestions (keep Home calm: backup lives in HomeBackupStatusBar and optional search lives in unified feature status / Settings)
    const suggestions: HomeSuggestionDto[] = []

    if (unavailableSources.length > 0) {
      suggestions.push({
        id: 'unavailable_source',
        kind: 'unavailable_source',
        title: `${unavailableSources.length} ${unavailableSources.length === 1 ? 'folder is' : 'folders are'} currently unavailable`,
        description:
          'Reconnect the drive or choose the updated folder location. Existing cataloged items remain browsable.',
        actionLabel: 'Check folders',
        critical: true,
        dismissible: false,
        count: unavailableSources.length
      })
    }

    if (recognitionEnabled && needsReviewCount > 0) {
      suggestions.push({
        id: 'review_people_matches',
        kind: 'review_people_matches',
        title: `Review ${needsReviewCount} possible ${needsReviewCount === 1 ? 'match' : 'matches'}`,
        description: 'Confirm or dismiss suggested matches in People & Pets.',
        actionLabel: 'Review matches',
        critical: false,
        dismissible: true,
        count: needsReviewCount
      })
    }

    const errorCoverageRow = db
      .prepare("SELECT COUNT(*) as cnt FROM identity_photo_coverage WHERE status = 'error';")
      .get() as { cnt: number }
    if (recognitionEnabled && Number(errorCoverageRow?.cnt ?? 0) > 0) {
      const cnt = Number(errorCoverageRow.cnt)
      suggestions.push({
        id: 'unprocessed_media',
        kind: 'unprocessed_media',
        title: `${cnt} ${cnt === 1 ? 'photo' : 'photos'} could not be processed`,
        description: 'Review files that reported errors during People & Pets analysis.',
        actionLabel: 'Open People & Pets',
        critical: false,
        dismissible: true,
        count: cnt
      })
    }

    return {
      libraryState,
      sourceCount: userSources.length,
      itemCount,
      unavailableSources,
      isRecoveredCatalog,
      peopleRow: {
        namedIdentities,
        totalNamedCount,
        unnamedGroupCount,
        needsReviewCount,
        recognitionEnabled,
        recognitionModelReady
      },
      recentMedia: {
        items: unifiedItems,
        mediaSort,
        hasReliableDates: datedItems.length > 0,
        datedItems,
        recentlyAddedItems,
        totalMediaCount,
        unknownCaptureDateCount
      },
      backupStatus,
      suggestions
    }
  }

  public async getSecondary(params?: { readonly nowMs?: number }): Promise<HomeSecondaryResponse> {
    const nowMs = params?.nowMs ?? Date.now()
    const memories = generateDeterministicMemories(this.catalog, nowMs)
    const docsPage = this.catalog.getDocumentRepository().getDocumentsPage({
      offset: 0,
      limit: 6
    })

    return {
      memories,
      recentDocuments: docsPage.items,
      totalDocumentCount: docsPage.totalCount
    }
  }

  public getMemoryPhotos(req: HomeGetMemoryPhotosRequest): HomeGetMemoryPhotosResponse {
    return queryMemoryPhotos(this.catalog, req.filterSpec, req.offset ?? 0, req.limit ?? 50)
  }

  public dismissMemory(memoryKey: string): void {
    const db = this.catalog.getRawDb()
    db.prepare(
      `INSERT INTO home_dismissed_memories (memory_key, dismissed_at_ms)
       VALUES (?, ?)
       ON CONFLICT(memory_key) DO UPDATE SET dismissed_at_ms = excluded.dismissed_at_ms;`
    ).run(memoryKey, Date.now())
  }

  public restoreDismissedMemories(): void {
    this.catalog.getRawDb().prepare('DELETE FROM home_dismissed_memories;').run()
  }
}
