/**
 * Personal Vault — Persistent Video Integrity & Recovery Service (Migration 31)
 *
 * Bridges real FFmpeg/FFprobe inspection & recovery with SQLite persistence:
 * - Never alters, moves, or deletes original files or verified vault copies.
 * - Uses vault-copy fallback when the original source folder is unavailable.
 * - Persists verification reports in `video_integrity_reports` and recovery
 *   provenance in `video_recovery_records`.
 * - Tracks active recovery operations by `jobId` for cooperative cancellation
 *   and clean shutdown.
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type {
  VideoIntegrityReportDto,
  VideoRecoveryRecordDto,
  VideoToolStatusResponse
} from '../../../shared/validation/video-doc-visual-schemas'
import { resolveReadableFileLocation } from '../backup/recovered-file-resolver'
import type { CatalogDatabase } from '../catalog/database'
import {
  probeVideoWithFfprobe,
  resolveLocalFfmpeg,
  verifyVideoDecodeWithFfmpeg
} from './ffmpeg-manager'
import { evaluateVideoIntegrity } from './integrity'
import { runSafeVideoRecovery, type VideoRecoveryMode } from './recovery'

export interface VideoRecoveryServiceOptions {
  readonly catalog: CatalogDatabase
  readonly userDataDir: string
  readonly resourcesPath?: string | null
  readonly isPackaged?: boolean
}

export class VideoRecoveryService {
  private readonly catalog: CatalogDatabase
  private readonly derivedMediaDir: string
  private readonly resourcesPath: string | null
  private readonly userDataDir: string
  private readonly isPackaged: boolean
  private readonly activeControllers = new Map<string, AbortController>()

  public constructor(options: VideoRecoveryServiceOptions) {
    this.catalog = options.catalog
    this.userDataDir = options.userDataDir
    this.derivedMediaDir = join(options.userDataDir, 'derived-media')
    this.resourcesPath = options.resourcesPath ?? null
    this.isPackaged = options.isPackaged ?? false
  }

  public async getToolStatus(): Promise<VideoToolStatusResponse> {
    const res = await resolveLocalFfmpeg({
      resourcesPath: this.resourcesPath,
      userDataDir: this.userDataDir,
      isPackaged: this.isPackaged,
      allowPathFallback: false
    })
    return {
      available: res.available,
      ffmpegVersion: res.ffmpegVersion,
      ffprobeVersion: res.ffprobeVersion,
      source: res.source,
      integrityVerified: res.integrityVerified,
      capabilities: res.capabilities,
      plainSummary: res.plainSummary
    }
  }

  public async checkIntegrity(locationId: number): Promise<VideoIntegrityReportDto> {
    const loc = this.catalog.getFileLocationById(locationId)
    if (!loc) {
      throw new Error(`Video location ${locationId} not found in catalog`)
    }

    const resolved = resolveReadableFileLocation(this.catalog, locationId, {
      verifyPayloadHash: false,
      preferVaultCopy: true,
      allowVaultCopyFallbackForUnavailableSource: true
    })
    const nowMs = Date.now()
    if (!resolved.ok || !existsSync(resolved.filePath)) {
      const dto: VideoIntegrityReportDto = {
        locationId,
        detectedFormat: 'unknown',
        extensionMismatch: false,
        copyVerified: false,
        containerReadable: false,
        videoStreamDetected: false,
        audioStreamDetected: false,
        playbackSupported: false,
        integrityLevel: 'not_checked',
        reviewCategory: 'needs_attention',
        plainSummary:
          'This video could not be found on disk or in your vault. Reconnect the original drive to check it.',
        technicalDetail: 'source_and_vault_unavailable',
        durationMs: null,
        widthPx: null,
        heightPx: null,
        rotationDeg: null,
        codecLabel: null,
        checkedAtMs: nowMs
      }
      // Do not overwrite an existing current integrity report for the same file version
      // with a transient "temporarily unavailable" check result.
      if (!this.getIntegrityReport(locationId)) {
        this.saveIntegrityReport(dto)
      }
      return dto
    }

    const baseReport = await evaluateVideoIntegrity({
      filePath: resolved.filePath,
      originalExtension: loc.extension,
      copyVerified: resolved.mode === 'vault_copy'
    })

    const tools = await resolveLocalFfmpeg({
      resourcesPath: this.resourcesPath,
      userDataDir: this.userDataDir,
      isPackaged: this.isPackaged,
      allowPathFallback: false
    })

    let dto: VideoIntegrityReportDto = {
      locationId,
      detectedFormat: baseReport.detectedFormat,
      extensionMismatch: baseReport.extensionMismatch,
      copyVerified: baseReport.copyVerified,
      containerReadable: baseReport.containerReadable,
      videoStreamDetected: baseReport.videoStreamDetected,
      audioStreamDetected: baseReport.audioStreamDetected,
      playbackSupported: baseReport.playbackSupported,
      integrityLevel: baseReport.integrityLevel,
      reviewCategory: baseReport.reviewCategory,
      plainSummary: baseReport.plainSummary,
      technicalDetail: baseReport.technicalDetail,
      durationMs: baseReport.durationMs,
      widthPx: baseReport.widthPx,
      heightPx: baseReport.heightPx,
      rotationDeg: baseReport.rotationDeg,
      codecLabel: baseReport.codecLabel,
      checkedAtMs: nowMs
    }

    if (tools.ffprobePath) {
      const probe = await probeVideoWithFfprobe(resolved.filePath, tools.ffprobePath)
      if (probe.containerReadable && probe.hasVideoStream) {
        let decodeAttempted = false
        let decodeOk = false
        if (tools.ffmpegPath) {
          decodeAttempted = true
          const dec = await verifyVideoDecodeWithFfmpeg(resolved.filePath, tools.ffmpegPath, {
            fullDecode: false
          })
          decodeOk = dec.ok
        }
        const chromiumCodecs = new Set(['h264', 'vp8', 'vp9', 'av1'])
        const codec = (probe.videoCodec ?? '').toLowerCase()
        const isPlayable = (!decodeAttempted || decodeOk) && chromiumCodecs.has(codec)
        dto = {
          ...dto,
          detectedFormat: probe.formatName ?? dto.detectedFormat,
          containerReadable: true,
          videoStreamDetected: probe.hasVideoStream,
          audioStreamDetected: probe.hasAudioStream,
          playbackSupported: isPlayable,
          integrityLevel: 'structure_only',
          reviewCategory: isPlayable
            ? 'ready_to_play'
            : decodeAttempted && !decodeOk
              ? 'possibly_damaged'
              : 'recovery_available',
          durationMs: probe.durationMs,
          widthPx: probe.widthPx,
          heightPx: probe.heightPx,
          rotationDeg: probe.rotationDeg,
          codecLabel: probe.videoCodec,
          plainSummary: isPlayable
            ? dto.extensionMismatch
              ? 'Verified playable video even though its filename ends with an image extension. Your original filename was preserved.'
              : decodeAttempted
                ? 'Video checked and sample frames decoded cleanly.'
                : 'Video container looks readable (frame decode check requires FFmpeg).'
            : decodeAttempted && !decodeOk
              ? 'This video file may be damaged. Try creating a recovered copy without changing your original.'
              : 'This video is readable, and you can create a playable copy for in-app viewing.'
        }
      }
    }

    this.saveIntegrityReport(dto)
    return dto
  }

  private saveIntegrityReport(dto: VideoIntegrityReportDto): void {
    const loc = this.catalog.getFileLocationById(dto.locationId)
    this.catalog
      .getRawDb()
      .prepare(
        `INSERT INTO video_integrity_reports (
          file_location_id, content_sha256, discovery_observation_id,
          detected_format, extension_mismatch, copy_verified,
          container_readable, video_stream_detected, audio_stream_detected, playback_supported,
          integrity_level, review_category, plain_summary, technical_detail,
          duration_ms, width_px, height_px, rotation_deg, codec_label, checked_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_location_id) DO UPDATE SET
          content_sha256 = excluded.content_sha256,
          discovery_observation_id = excluded.discovery_observation_id,
          detected_format = excluded.detected_format,
          extension_mismatch = excluded.extension_mismatch,
          copy_verified = excluded.copy_verified,
          container_readable = excluded.container_readable,
          video_stream_detected = excluded.video_stream_detected,
          audio_stream_detected = excluded.audio_stream_detected,
          playback_supported = excluded.playback_supported,
          integrity_level = excluded.integrity_level,
          review_category = excluded.review_category,
          plain_summary = excluded.plain_summary,
          technical_detail = excluded.technical_detail,
          duration_ms = excluded.duration_ms,
          width_px = excluded.width_px,
          height_px = excluded.height_px,
          rotation_deg = excluded.rotation_deg,
          codec_label = excluded.codec_label,
          checked_at_ms = excluded.checked_at_ms`
      )
      .run(
        dto.locationId,
        loc?.activeHash ?? null,
        loc?.discoveryObservationId ?? null,
        dto.detectedFormat,
        dto.extensionMismatch ? 1 : 0,
        dto.copyVerified ? 1 : 0,
        dto.containerReadable ? 1 : 0,
        dto.videoStreamDetected ? 1 : 0,
        dto.audioStreamDetected ? 1 : 0,
        dto.playbackSupported ? 1 : 0,
        dto.integrityLevel,
        dto.reviewCategory,
        dto.plainSummary,
        dto.technicalDetail,
        dto.durationMs,
        dto.widthPx,
        dto.heightPx,
        dto.rotationDeg,
        dto.codecLabel,
        dto.checkedAtMs
      )
  }

  /**
   * Returns the current integrity report for `locationId`, or `null` if absent or stale
   * (does not match the file's current active SHA-256 / discovery observation).
   */
  public getIntegrityReport(locationId: number): VideoIntegrityReportDto | null {
    const loc = this.catalog.getFileLocationById(locationId)
    if (!loc) return null
    const row = this.catalog
      .getRawDb()
      .prepare(`SELECT * FROM video_integrity_reports WHERE file_location_id = ? LIMIT 1`)
      .get(locationId) as
      | {
          file_location_id: number
          content_sha256: string | null
          discovery_observation_id: number | null
          detected_format: string
          extension_mismatch: number
          copy_verified: number
          container_readable: number
          video_stream_detected: number
          audio_stream_detected: number
          playback_supported: number
          integrity_level: VideoIntegrityReportDto['integrityLevel']
          review_category: VideoIntegrityReportDto['reviewCategory']
          plain_summary: string
          technical_detail: string | null
          duration_ms: number | null
          width_px: number | null
          height_px: number | null
          rotation_deg: number | null
          codec_label: string | null
          checked_at_ms: number
        }
      | undefined
    if (!row) return null
    if (loc.activeHash) {
      if (!row.content_sha256 || row.content_sha256 !== loc.activeHash) return null
    } else if (
      row.discovery_observation_id === null ||
      row.discovery_observation_id !== loc.discoveryObservationId
    ) {
      return null
    }
    return {
      locationId: row.file_location_id,
      detectedFormat: row.detected_format,
      extensionMismatch: row.extension_mismatch === 1,
      copyVerified: row.copy_verified === 1,
      containerReadable: row.container_readable === 1,
      videoStreamDetected: row.video_stream_detected === 1,
      audioStreamDetected: row.audio_stream_detected === 1,
      playbackSupported: row.playback_supported === 1,
      integrityLevel: row.integrity_level,
      reviewCategory: row.review_category,
      plainSummary: row.plain_summary,
      technicalDetail: row.technical_detail,
      durationMs: row.duration_ms,
      widthPx: row.width_px,
      heightPx: row.height_px,
      rotationDeg: row.rotation_deg,
      codecLabel: row.codec_label,
      checkedAtMs: row.checked_at_ms
    }
  }

  public async recoverVideo(
    locationId: number,
    mode: VideoRecoveryMode,
    jobId?: string
  ): Promise<VideoRecoveryRecordDto> {
    if (jobId && this.activeControllers.has(jobId)) {
      throw new Error(`A video recovery operation with jobId "${jobId}" is already running.`)
    }
    const ac = new AbortController()
    if (jobId) {
      this.activeControllers.set(jobId, ac)
    }

    try {
      const resolved = resolveReadableFileLocation(this.catalog, locationId, {
        verifyPayloadHash: false,
        preferVaultCopy: true,
        allowVaultCopyFallbackForUnavailableSource: true
      })

      // Reuse an existing verified derived copy of the same mode ONLY when bound to current source SHA-256
      // AND passing containment, size, and SHA-256 checks.
      const currentLoc = this.catalog.getFileLocationById(locationId)
      const currentSha = currentLoc?.activeHash ?? null
      const existingHistory = currentSha ? this.getRecoveryHistoryInternal(locationId) : []
      const derivedRoot = resolve(this.derivedMediaDir)
      for (const rec of existingHistory) {
        if (
          rec.sourceContentSha256 !== currentSha ||
          rec.mode !== mode ||
          !rec.decodeVerified ||
          !rec.derivedPath ||
          !rec.derivedSha256 ||
          !rec.derivedByteSize ||
          (rec.status !== 'recovered' &&
            rec.status !== 'playable_copy_created' &&
            rec.status !== 'partial_recovery')
        ) {
          continue
        }
        const resolvedDerived = resolve(rec.derivedPath)
        if (!resolvedDerived.toLowerCase().startsWith((derivedRoot + sep).toLowerCase())) continue
        try {
          if (!existsSync(resolvedDerived)) continue
          if (statSync(resolvedDerived).size !== rec.derivedByteSize) continue
          const actualSha = await new Promise<string>((res, rej) => {
            const h = createHash('sha256')
            const s = createReadStream(resolvedDerived)
            s.on('data', (chunk) => h.update(chunk))
            s.on('end', () => res(h.digest('hex').toLowerCase()))
            s.on('error', rej)
          })
          if (actualSha === rec.derivedSha256.toLowerCase()) {
            return rec
          }
        } catch {
          // Derived copy unreadable or corrupted; fall through to regenerate
        }
      }

      const tools = await resolveLocalFfmpeg({
        resourcesPath: this.resourcesPath,
        userDataDir: this.userDataDir,
        isPackaged: this.isPackaged,
        allowPathFallback: false
      })
      mkdirSync(this.derivedMediaDir, { recursive: true })
      const nowMs = Date.now()
      if (!resolved.ok || !existsSync(resolved.filePath)) {
        return this.insertRecoveryRecord({
          sourceLocationId: locationId,
          mode,
          status: 'unable_to_recover',
          derivedPath: null,
          derivedSha256: null,
          derivedByteSize: null,
          durationMs: null,
          widthPx: null,
          heightPx: null,
          videoStreamPreserved: null,
          audioStreamPreserved: null,
          decodeVerified: false,
          comparisonNotes: null,
          plainSummary:
            'This video could not be found on disk or in your vault. Reconnect the original drive to try again.',
          technicalDetail: 'source_and_vault_unavailable',
          createdAtMs: nowMs
        })
      }

      const result = await runSafeVideoRecovery({
        sourcePath: resolved.filePath,
        outputDir: this.derivedMediaDir,
        mode,
        ffmpegPath: tools.ffmpegPath,
        ffprobePath: tools.ffprobePath,
        signal: ac.signal
      })

      return this.insertRecoveryRecord({
        sourceLocationId: locationId,
        mode,
        status: result.status,
        derivedPath: result.outputPath,
        derivedSha256: result.outputSha256,
        derivedByteSize: result.outputByteSize,
        durationMs: result.comparison?.recovered?.durationMs ?? null,
        widthPx: result.comparison?.recovered?.widthPx ?? null,
        heightPx: result.comparison?.recovered?.heightPx ?? null,
        videoStreamPreserved: result.comparison?.videoStreamPreserved ?? null,
        audioStreamPreserved: result.comparison?.audioStreamPreserved ?? null,
        decodeVerified: result.comparison?.decodeVerified ?? false,
        comparisonNotes: result.comparison?.notes ?? null,
        plainSummary: result.plainSummary,
        technicalDetail: result.technicalDetail,
        createdAtMs: Date.now()
      })
    } finally {
      if (jobId) {
        this.activeControllers.delete(jobId)
      }
    }
  }

  private insertRecoveryRecord(rec: Omit<VideoRecoveryRecordDto, 'id'>): VideoRecoveryRecordDto {
    const loc = this.catalog.getFileLocationById(rec.sourceLocationId)
    const info = this.catalog
      .getRawDb()
      .prepare(
        `INSERT INTO video_recovery_records (
          source_location_id, source_content_sha256, source_discovery_observation_id,
          mode, status, derived_path, derived_sha256, derived_byte_size,
          duration_ms, width_px, height_px, video_stream_preserved, audio_stream_preserved,
          decode_verified, comparison_notes, plain_summary, technical_detail, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.sourceLocationId,
        loc?.activeHash ?? null,
        loc?.discoveryObservationId ?? null,
        rec.mode,
        rec.status,
        rec.derivedPath,
        rec.derivedSha256,
        rec.derivedByteSize,
        rec.durationMs,
        rec.widthPx,
        rec.heightPx,
        rec.videoStreamPreserved === null ? null : rec.videoStreamPreserved ? 1 : 0,
        rec.audioStreamPreserved === null ? null : rec.audioStreamPreserved ? 1 : 0,
        rec.decodeVerified ? 1 : 0,
        rec.comparisonNotes,
        rec.plainSummary,
        rec.technicalDetail,
        rec.createdAtMs
      )
    return {
      id: Number(info.lastInsertRowid),
      ...rec
    }
  }

  public async ensureDerivedCopyAvailable(
    locationId: number,
    recoveryId: number
  ): Promise<VideoRecoveryRecordDto | null> {
    const currentLoc = this.catalog.getFileLocationById(locationId)
    const history = this.getRecoveryHistoryInternal(locationId)
    const record = history.find((r) => r.id === recoveryId)
    if (!record || !currentLoc) return null
    if (currentLoc.activeHash) {
      if (!record.sourceContentSha256 || record.sourceContentSha256 !== currentLoc.activeHash) {
        return null
      }
    } else if (
      record.sourceDiscoveryObservationId === null ||
      record.sourceDiscoveryObservationId !== currentLoc.discoveryObservationId
    ) {
      return null
    }

    const isRecoverableStatus =
      record.status === 'recovered' ||
      record.status === 'playable_copy_created' ||
      record.status === 'partial_recovery'
    if (!record.decodeVerified || !isRecoverableStatus) {
      return null
    }

    const derivedRoot = resolve(this.derivedMediaDir)
    if (record.derivedPath && record.derivedSha256 && record.derivedByteSize) {
      const resolvedDerived = resolve(record.derivedPath)
      if (resolvedDerived.toLowerCase().startsWith((derivedRoot + sep).toLowerCase())) {
        try {
          if (
            existsSync(resolvedDerived) &&
            statSync(resolvedDerived).size === record.derivedByteSize
          ) {
            const actualSha = await new Promise<string>((res, rej) => {
              const h = createHash('sha256')
              const s = createReadStream(resolvedDerived)
              s.on('data', (chunk) => h.update(chunk))
              s.on('end', () => res(h.digest('hex').toLowerCase()))
              s.on('error', rej)
            })
            if (actualSha === record.derivedSha256.toLowerCase()) {
              return record
            }
          }
        } catch {
          // Missing or corrupted local derived copy; fall through to regenerate
        }
      }
    }

    // Derived cache is excluded from backup snapshots (or cleared on restore).
    // Automatically regenerate from the verified source/vault copy into this profile's derived-media dir.
    const resolvedSource = resolveReadableFileLocation(this.catalog, locationId, {
      verifyPayloadHash: false,
      preferVaultCopy: true,
      allowVaultCopyFallbackForUnavailableSource: true
    })
    if (!resolvedSource.ok || !existsSync(resolvedSource.filePath)) {
      return null
    }

    const tools = await resolveLocalFfmpeg({
      resourcesPath: this.resourcesPath,
      userDataDir: this.userDataDir,
      isPackaged: this.isPackaged,
      allowPathFallback: false
    })
    mkdirSync(this.derivedMediaDir, { recursive: true })
    const result = await runSafeVideoRecovery({
      sourcePath: resolvedSource.filePath,
      outputDir: this.derivedMediaDir,
      mode: record.mode,
      ffmpegPath: tools.ffmpegPath,
      ffprobePath: tools.ffprobePath
    })
    if (
      !result.outputPath ||
      !result.outputSha256 ||
      !result.outputByteSize ||
      !result.comparison?.decodeVerified
    ) {
      return null
    }

    const updatedAtMs = Date.now()
    this.catalog
      .getRawDb()
      .prepare(
        `UPDATE video_recovery_records
         SET status = ?,
             derived_path = ?,
             derived_sha256 = ?,
             derived_byte_size = ?,
             duration_ms = ?,
             width_px = ?,
             height_px = ?,
             video_stream_preserved = ?,
             audio_stream_preserved = ?,
             decode_verified = ?,
             comparison_notes = ?,
             plain_summary = ?,
             technical_detail = ?,
             created_at_ms = ?
         WHERE id = ? AND source_location_id = ?`
      )
      .run(
        result.status,
        result.outputPath,
        result.outputSha256,
        result.outputByteSize,
        result.comparison.recovered?.durationMs ?? record.durationMs,
        result.comparison.recovered?.widthPx ?? record.widthPx,
        result.comparison.recovered?.heightPx ?? record.heightPx,
        result.comparison.videoStreamPreserved === null
          ? null
          : result.comparison.videoStreamPreserved
            ? 1
            : 0,
        result.comparison.audioStreamPreserved === null
          ? null
          : result.comparison.audioStreamPreserved
            ? 1
            : 0,
        1,
        result.comparison.notes ?? record.comparisonNotes,
        result.plainSummary,
        result.technicalDetail,
        updatedAtMs,
        record.id,
        locationId
      )

    return {
      ...record,
      status: result.status,
      derivedPath: result.outputPath,
      derivedSha256: result.outputSha256,
      derivedByteSize: result.outputByteSize,
      durationMs: result.comparison.recovered?.durationMs ?? record.durationMs,
      widthPx: result.comparison.recovered?.widthPx ?? record.widthPx,
      heightPx: result.comparison.recovered?.heightPx ?? record.heightPx,
      videoStreamPreserved: result.comparison.videoStreamPreserved ?? record.videoStreamPreserved,
      audioStreamPreserved: result.comparison.audioStreamPreserved ?? record.audioStreamPreserved,
      decodeVerified: true,
      comparisonNotes: result.comparison.notes ?? record.comparisonNotes,
      plainSummary: result.plainSummary,
      technicalDetail: result.technicalDetail,
      createdAtMs: updatedAtMs
    }
  }

  private getRecoveryHistoryInternal(locationId: number): Array<
    VideoRecoveryRecordDto & {
      readonly sourceContentSha256: string | null
      readonly sourceDiscoveryObservationId: number | null
    }
  > {
    const rows = this.catalog
      .getRawDb()
      .prepare(
        `SELECT * FROM video_recovery_records
         WHERE source_location_id = ?
         ORDER BY created_at_ms DESC, id DESC
         LIMIT 50`
      )
      .all(locationId) as Array<{
      id: number
      source_location_id: number
      source_content_sha256: string | null
      source_discovery_observation_id: number | null
      mode: VideoRecoveryMode
      status: VideoRecoveryRecordDto['status']
      derived_path: string | null
      derived_sha256: string | null
      derived_byte_size: number | null
      duration_ms: number | null
      width_px: number | null
      height_px: number | null
      video_stream_preserved: number | null
      audio_stream_preserved: number | null
      decode_verified: number
      comparison_notes: string | null
      plain_summary: string
      technical_detail: string | null
      created_at_ms: number
    }>

    return rows.map((r) => ({
      id: r.id,
      sourceLocationId: r.source_location_id,
      sourceContentSha256: r.source_content_sha256 ?? null,
      sourceDiscoveryObservationId: r.source_discovery_observation_id ?? null,
      mode: r.mode,
      status: r.status,
      derivedPath: r.derived_path,
      derivedSha256: r.derived_sha256,
      derivedByteSize: r.derived_byte_size,
      durationMs: r.duration_ms,
      widthPx: r.width_px,
      heightPx: r.height_px,
      videoStreamPreserved:
        r.video_stream_preserved === null ? null : r.video_stream_preserved === 1,
      audioStreamPreserved:
        r.audio_stream_preserved === null ? null : r.audio_stream_preserved === 1,
      decodeVerified: r.decode_verified === 1,
      comparisonNotes: r.comparison_notes,
      plainSummary: r.plain_summary,
      technicalDetail: r.technical_detail,
      createdAtMs: r.created_at_ms
    }))
  }

  public getRecoveryHistory(locationId: number): VideoRecoveryRecordDto[] {
    const currentLoc = this.catalog.getFileLocationById(locationId)
    return this.getRecoveryHistoryInternal(locationId).map((record) => {
      const matchesCurrentFile = currentLoc
        ? currentLoc.activeHash
          ? record.sourceContentSha256 === currentLoc.activeHash
          : record.sourceDiscoveryObservationId === currentLoc.discoveryObservationId
        : false
      return {
        id: record.id,
        sourceLocationId: record.sourceLocationId,
        mode: record.mode,
        status: record.status,
        derivedPath: record.derivedPath,
        derivedSha256: record.derivedSha256,
        derivedByteSize: record.derivedByteSize,
        durationMs: record.durationMs,
        widthPx: record.widthPx,
        heightPx: record.heightPx,
        videoStreamPreserved: record.videoStreamPreserved,
        audioStreamPreserved: record.audioStreamPreserved,
        decodeVerified: record.decodeVerified,
        comparisonNotes: record.comparisonNotes,
        plainSummary: record.plainSummary,
        technicalDetail: record.technicalDetail,
        createdAtMs: record.createdAtMs,
        matchesCurrentFile
      }
    })
  }

  public cancelOperation(jobId: string): boolean {
    const ac = this.activeControllers.get(jobId)
    if (!ac) return false
    ac.abort()
    return true
  }

  public shutdown(): void {
    for (const ac of this.activeControllers.values()) {
      ac.abort()
    }
    this.activeControllers.clear()
  }
}
