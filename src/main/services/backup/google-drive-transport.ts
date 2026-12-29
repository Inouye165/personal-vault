/**
 * Personal Vault — Stage 8B Slice 3: Google Drive Backup Transport
 *
 * Implements `BackupTransport` over Google Drive REST API v3:
 * - Requires encrypted (`aes-256-gcm-v1`) repositories
 * - Folder layout mirroring `pv-backup-v1` under a dedicated Drive root folder
 * - Duplicate-rejecting lookups and idempotent create-reconciliation on lost POST responses
 * - Multipart uploads (`uploadType=multipart`) for small metadata files
 * - Resumable uploads (`uploadType=resumable`) with 256 KiB-aligned chunks,
 *   server-confirmed `308` Range tracking, bounded no-progress retries, and
 *   `Content-Range: bytes * /<total>` status recovery (including lost final-PUT responses)
 * - `TransferRateLimiter` pacing and `AbortSignal` cancellation
 */

import { createHash } from 'node:crypto'
import type { BackupRepository } from '../catalog/backup-repository'
import {
  BACKUP_FORMAT_VERSION,
  BackupRepositoryIdentityV1Schema,
  BackupSnapshotCompleteMarkerV1Schema,
  BackupSnapshotInProgressMarkerV1Schema,
  isValidBackupSnapshotId,
  type BackupRepositoryIdentityV1,
  type BackupSnapshotCompleteMarkerV1,
  type BackupSnapshotInProgressMarkerV1
} from '../../../shared/validation/backup-schemas'
import { BackupSnapshotError } from './errors'
import { TransferRateLimiter } from './rate-limiter'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR,
  type BackupTransport,
  type LocalBackupTestHooks
} from './transport'

export const DRIVE_RESUMABLE_CHUNK_ALIGN_BYTES = 256 * 1024 // 262,144 bytes (Google Drive API v3 rule)
export const DEFAULT_DRIVE_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024 // 2 MiB (8 * 256 KiB)
export const DEFAULT_DRIVE_RESUMABLE_THRESHOLD_BYTES = 256 * 1024 // 256 KiB
export const GOOGLE_DRIVE_API_BASE_URL = 'https://www.googleapis.com/drive/v3'
export const GOOGLE_DRIVE_UPLOAD_BASE_URL = 'https://www.googleapis.com/upload/drive/v3'
const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'

export interface DriveFileMetadata {
  readonly id: string
  readonly name: string
  readonly mimeType?: string
  readonly size?: string
  readonly parents?: readonly string[]
}

export interface GoogleDriveResumableSessionStore {
  get(key: string): string | undefined
  set(key: string, sessionUri: string): void
  delete(key: string): void
}

export interface GoogleDriveDurableUploadState {
  readonly pregeneratedFileId: string
  readonly sessionUri: string | null
  readonly contentSha256: string | null
  readonly byteSize: number | null
}

export interface GoogleDriveUploadStateStore {
  get(resourceKey: string): GoogleDriveDurableUploadState | null
  set(resourceKey: string, state: GoogleDriveDurableUploadState): void
  delete(resourceKey: string): void
}

export interface GoogleDriveBandwidthMeter {
  reserveUploadBytes(bytes: number): void
}

export function createSqlDriveUploadStateStore(
  backupRepo: BackupRepository,
  destinationId: string,
  jobId?: string | null
): GoogleDriveUploadStateStore {
  return {
    get(resourceKey: string): GoogleDriveDurableUploadState | null {
      const row = backupRepo.getDriveUploadState(destinationId, resourceKey)
      if (!row) return null
      return {
        pregeneratedFileId: row.pregeneratedFileId,
        sessionUri: row.sessionUri,
        contentSha256: row.contentSha256,
        byteSize: row.byteSize
      }
    },
    set(resourceKey: string, state: GoogleDriveDurableUploadState): void {
      backupRepo.upsertDriveUploadState({
        destinationId,
        resourceKey,
        pregeneratedFileId: state.pregeneratedFileId,
        sessionUri: state.sessionUri,
        contentSha256: state.contentSha256,
        byteSize: state.byteSize,
        jobId: jobId ?? null
      })
    },
    delete(resourceKey: string): void {
      backupRepo.deleteDriveUploadState(destinationId, resourceKey)
    }
  }
}

export function createSqlDriveBandwidthMeter(
  backupRepo: BackupRepository,
  destinationId: string,
  dailyBudgetBytes: number | null,
  jobId?: string | null,
  nowMs?: () => number
): GoogleDriveBandwidthMeter {
  return {
    reserveUploadBytes(bytes: number): void {
      if (bytes <= 0) return
      const res = backupRepo.tryReserveRollingBandwidth({
        destinationId,
        jobId: jobId ?? null,
        bytesToReserve: bytes,
        dailyBudgetBytes,
        nowMs: nowMs ? nowMs() : undefined
      })
      if (!res.allowed) {
        throw new BackupSnapshotError(
          'daily_budget_exhausted',
          `Google Drive rolling 24h bandwidth budget exhausted (${res.usedBytes} / ${String(dailyBudgetBytes)} bytes used; requested ${bytes} bytes)`
        )
      }
    }
  }
}

export interface GoogleDriveTransportOptions {
  readonly rootFolderId: string
  readonly getAccessToken: () => Promise<string> | string
  readonly forceRefreshAccessToken?: () => Promise<string> | string
  readonly onAuthExpired?: (reason: string) => void
  readonly requestTimeoutMs?: number
  readonly transferTimeoutMs?: number
  readonly fetchFn?: typeof fetch
  readonly apiBaseUrl?: string
  readonly uploadBaseUrl?: string
  readonly uploadChunkSizeBytes?: number
  readonly resumableThresholdBytes?: number
  readonly retryDelaysMs?: readonly number[]
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly rateLimiter?: TransferRateLimiter
  readonly sessionStore?: GoogleDriveResumableSessionStore
  readonly uploadStateStore?: GoogleDriveUploadStateStore
  readonly bandwidthMeter?: GoogleDriveBandwidthMeter
  readonly hooks?: LocalBackupTestHooks
  readonly onRetry?: (info: {
    readonly attempt: number
    readonly delayMs: number
    readonly context: string
    readonly status?: number | null
  }) => void
}

const DEFAULT_DRIVE_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_DRIVE_TRANSFER_TIMEOUT_MS = 120_000

function createComposedRequestSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; didTimeout: () => boolean; dispose: () => void } {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason)
  }

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason)
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }

  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Google Drive request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof (timer as NodeJS.Timeout).unref === 'function') {
      ;(timer as NodeJS.Timeout).unref()
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort)
      }
    }
  }
}

function classifyDrive403Reason(bodyText: string): string | null {
  const reasons = extractDriveErrorReasons(bodyText)
  if (reasons.some((r) => r === 'insufficientPermissions' || r === 'insufficientFilePermissions')) {
    return 'Google Drive permission is missing for this backup folder. Reconnect your Google Drive account.'
  }
  if (reasons.some((r) => r === 'accessNotConfigured')) {
    return 'Google Drive API is not enabled for this Google Cloud project.'
  }
  return null
}

function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function parseDriveRangeEndByte(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null
  const match = /^bytes=0-(\d+)$/i.exec(rangeHeader.trim())
  if (!match) return null
  const endByte = Number(match[1])
  return Number.isSafeInteger(endByte) && endByte >= 0 ? endByte : null
}

const MAX_RETRY_AFTER_MS = 60_000

function extractDriveErrorReasons(bodyText: string): string[] {
  if (!bodyText || !bodyText.trim().startsWith('{')) return []
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { errors?: Array<{ reason?: string }>; status?: string; message?: string }
    }
    const reasons: string[] = []
    if (Array.isArray(parsed.error?.errors)) {
      for (const entry of parsed.error.errors) {
        if (typeof entry?.reason === 'string' && entry.reason.length > 0) {
          reasons.push(entry.reason)
        }
      }
    }
    if (typeof parsed.error?.status === 'string') {
      reasons.push(parsed.error.status)
    }
    return reasons
  } catch {
    return []
  }
}

export function parseRetryAfterSeconds(headerValue: string | null | undefined): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed)
    return Number.isFinite(sec) && sec >= 0 ? sec : null
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    const deltaSec = Math.ceil((dateMs - Date.now()) / 1000)
    return deltaSec > 0 ? deltaSec : 0
  }
  return null
}

export function isDriveRateLimitBody(status: number, bodyText: string): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  const reasons = extractDriveErrorReasons(bodyText)
  if (reasons.some((r) => r === 'rateLimitExceeded' || r === 'userRateLimitExceeded')) {
    return true
  }
  return /rateLimitExceeded|userRateLimitExceeded|rate limit exceeded/i.test(bodyText)
}

export function isDriveQuotaExceededBody(bodyText: string): boolean {
  const reasons = extractDriveErrorReasons(bodyText)
  if (reasons.includes('storageQuotaExceeded')) return true
  return bodyText.includes('storageQuotaExceeded')
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

async function isRetryableHttpResponse(
  res: Response
): Promise<{ retryable: boolean; bodyText?: string }> {
  if (isRetryableStatus(res.status)) {
    return { retryable: true }
  }
  if (res.status === 403) {
    try {
      const bodyText = await res.clone().text()
      return { retryable: isDriveRateLimitBody(403, bodyText), bodyText }
    } catch {
      return { retryable: false }
    }
  }
  return { retryable: false }
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
  }
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new BackupSnapshotError('backup_cancelled', 'Backup cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class GoogleDriveTransport implements BackupTransport {
  public readonly requiresEncryption = true

  private readonly rootFolderId: string
  private readonly getAccessToken: () => Promise<string> | string
  private readonly forceRefreshAccessToken?: () => Promise<string> | string
  private readonly onAuthExpired?: (reason: string) => void
  private readonly requestTimeoutMs: number
  private readonly transferTimeoutMs: number
  private readonly fetchFn: typeof fetch
  private readonly apiBaseUrl: string
  private readonly uploadBaseUrl: string
  private readonly uploadChunkSizeBytes: number
  private readonly resumableThresholdBytes: number
  private readonly retryDelaysMs: readonly number[]
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly rateLimiter: TransferRateLimiter
  private readonly sessionStore: GoogleDriveResumableSessionStore
  private readonly uploadStateStore: GoogleDriveUploadStateStore
  private readonly bandwidthMeter?: GoogleDriveBandwidthMeter
  private readonly hooks?: LocalBackupTestHooks
  private readonly onRetry?: GoogleDriveTransportOptions['onRetry']
  private readonly folderCache = new Map<string, string>()
  private readonly committedFileIdCache = new Map<string, string>()
  private readonly objectPrefixFolderIds = new Set<string>()
  private readonly prefixLookupSeen = new Set<string>()
  private readonly prefixListingCache = new Map<string, Map<string, DriveFileMetadata[]>>()
  private readonly prefixListingInFlight = new Map<
    string,
    Promise<Map<string, DriveFileMetadata[]>>
  >()
  private readonly pregeneratedIdPool: string[] = []

  public constructor(options: GoogleDriveTransportOptions) {
    const chunkSize = options.uploadChunkSizeBytes ?? DEFAULT_DRIVE_UPLOAD_CHUNK_BYTES
    if (chunkSize <= 0 || chunkSize % DRIVE_RESUMABLE_CHUNK_ALIGN_BYTES !== 0) {
      throw new BackupSnapshotError(
        'backup_staging_error',
        `Google Drive uploadChunkSizeBytes (${chunkSize}) must be a positive multiple of ${DRIVE_RESUMABLE_CHUNK_ALIGN_BYTES} bytes`
      )
    }
    this.rootFolderId = options.rootFolderId
    this.getAccessToken = options.getAccessToken
    this.forceRefreshAccessToken = options.forceRefreshAccessToken
    this.onAuthExpired = options.onAuthExpired
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_DRIVE_REQUEST_TIMEOUT_MS
    this.transferTimeoutMs = options.transferTimeoutMs ?? DEFAULT_DRIVE_TRANSFER_TIMEOUT_MS
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis)
    this.apiBaseUrl = (options.apiBaseUrl ?? GOOGLE_DRIVE_API_BASE_URL).replace(/\/+$/, '')
    this.uploadBaseUrl = (options.uploadBaseUrl ?? GOOGLE_DRIVE_UPLOAD_BASE_URL).replace(/\/+$/, '')
    this.uploadChunkSizeBytes = chunkSize
    this.resumableThresholdBytes =
      options.resumableThresholdBytes ?? DEFAULT_DRIVE_RESUMABLE_THRESHOLD_BYTES
    this.retryDelaysMs = options.retryDelaysMs ?? [500, 1500, 3500]
    this.sleepFn = options.sleepFn ?? sleepWithAbort
    this.rateLimiter = options.rateLimiter ?? new TransferRateLimiter({ maxBytesPerSecond: null })
    this.sessionStore = options.sessionStore ?? new Map<string, string>()
    if (options.uploadStateStore) {
      this.uploadStateStore = options.uploadStateStore
    } else {
      const inMemoryStates = new Map<string, GoogleDriveDurableUploadState>()
      this.uploadStateStore = {
        get: (k) => inMemoryStates.get(k) ?? null,
        set: (k, v) => inMemoryStates.set(k, v),
        delete: (k) => {
          inMemoryStates.delete(k)
        }
      }
    }
    this.bandwidthMeter = options.bandwidthMeter
    this.hooks = options.hooks
    this.onRetry = options.onRetry
  }

  private checkCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
  }

  private assertSafeObjectId(objectId: string): string {
    if (!objectId || typeof objectId !== 'string' || !/^[0-9a-f]{64}$/i.test(objectId)) {
      throw new BackupSnapshotError(
        'backup_containment_error',
        'Backup object identifier must be a valid SHA-256 hex digest'
      )
    }
    return objectId.toLowerCase()
  }

  private assertSafeSnapshotId(snapshotId: string): void {
    if (!isValidBackupSnapshotId(snapshotId)) {
      throw new BackupSnapshotError(
        'snapshot_id_invalid',
        'Snapshot identifier is invalid and cannot be accessed safely'
      )
    }
  }

  private async authHeaders(
    extra?: Record<string, string>,
    forceRefresh = false
  ): Promise<Record<string, string>> {
    const token =
      forceRefresh && this.forceRefreshAccessToken
        ? await this.forceRefreshAccessToken()
        : await this.getAccessToken()
    return {
      ...extra,
      Authorization: `Bearer ${token}`
    }
  }

  private computeRetryDelayMs(attempt: number, res?: Response | null): number {
    const baseDelay =
      this.retryDelaysMs[attempt] ?? this.retryDelaysMs[this.retryDelaysMs.length - 1] ?? 500
    const retryAfterSeconds = parseRetryAfterSeconds(res?.headers.get('Retry-After'))
    if (retryAfterSeconds === null) {
      return baseDelay
    }
    return Math.min(Math.max(baseDelay, retryAfterSeconds * 1000), MAX_RETRY_AFTER_MS)
  }

  private async throwHttpError(res: Response, context: string): Promise<never> {
    const bodyText = await res.text()
    throw this.mapHttpError(res.status, bodyText, context, res.headers.get('Retry-After'))
  }

  private mapHttpError(
    status: number,
    bodyText: string,
    context: string,
    retryAfterHeader?: string | null
  ): BackupSnapshotError {
    const safeBody = bodyText.length > 256 ? `${bodyText.slice(0, 256)}…` : bodyText
    if (status === 401 || status === 403 || status === 429) {
      if (isDriveQuotaExceededBody(bodyText)) {
        return new BackupSnapshotError(
          'destination_disk_full',
          `Google Drive storage quota exceeded during ${context}`
        )
      }
      if (isDriveRateLimitBody(status, bodyText)) {
        const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader)
        const retrySuffix = retryAfterSeconds !== null ? ` (retry after ${retryAfterSeconds}s)` : ''
        return new BackupSnapshotError(
          'destination_rate_limited',
          `Google Drive is temporarily limiting requests during ${context}${retrySuffix}`,
          retryAfterSeconds
        )
      }
      if (status === 403) {
        const classified = classifyDrive403Reason(bodyText)
        if (classified) {
          return new BackupSnapshotError('destination_access_denied', classified)
        }
      }
      return new BackupSnapshotError(
        'destination_access_denied',
        `Google Drive access denied (${status}) during ${context}: ${safeBody}`
      )
    }
    if (status === 507) {
      return new BackupSnapshotError(
        'destination_disk_full',
        `Google Drive storage quota exceeded (${status}) during ${context}`
      )
    }
    if (status === 404) {
      return new BackupSnapshotError(
        'destination_unavailable',
        `Google Drive resource not found (${status}) during ${context}`
      )
    }
    if (isRetryableStatus(status)) {
      return new BackupSnapshotError(
        'destination_unavailable',
        `Google Drive transient failure (${status}) during ${context}: ${safeBody}`
      )
    }
    return new BackupSnapshotError(
      'destination_write_failed',
      `Google Drive request failed (${status}) during ${context}: ${safeBody}`
    )
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    context: string,
    signal?: AbortSignal,
    timeoutMs: number = this.requestTimeoutMs
  ): Promise<Response> {
    let lastError: unknown
    let attemptedTokenRefresh = false
    const hasBearerAuth =
      init.headers !== undefined &&
      typeof init.headers === 'object' &&
      !Array.isArray(init.headers) &&
      !(init.headers instanceof Headers) &&
      Object.keys(init.headers).some((k) => k.toLowerCase() === 'authorization')

    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      this.checkCancelled(signal)
      const composed = createComposedRequestSignal(signal, timeoutMs)
      try {
        let headers = init.headers
        if (hasBearerAuth) {
          const baseHeaders = { ...(init.headers as Record<string, string>) }
          const authKey = Object.keys(baseHeaders).find((k) => k.toLowerCase() === 'authorization')
          if (authKey) delete baseHeaders[authKey]
          headers = await this.authHeaders(baseHeaders, false)
        }
        const res = await this.fetchFn(url, { ...init, headers, signal: composed.signal })
        if (res.status === 401 && hasBearerAuth) {
          if (this.forceRefreshAccessToken && !attemptedTokenRefresh) {
            attemptedTokenRefresh = true
            try {
              await res.body?.cancel?.()
            } catch {
              // ignore cancel error
            }
            const baseHeaders = { ...(init.headers as Record<string, string>) }
            const authKey = Object.keys(baseHeaders).find(
              (k) => k.toLowerCase() === 'authorization'
            )
            if (authKey) delete baseHeaders[authKey]
            let refreshedHeaders: Record<string, string>
            try {
              refreshedHeaders = await this.authHeaders(baseHeaders, true)
            } catch (refreshErr) {
              if (signal?.aborted) {
                throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
              }
              if (refreshErr instanceof BackupSnapshotError) {
                if (refreshErr.code === 'destination_access_denied') {
                  this.onAuthExpired?.(refreshErr.message)
                }
                throw refreshErr
              }
              const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
              this.onAuthExpired?.(`Google Drive authorization refresh failed: ${msg}`)
              throw new BackupSnapshotError(
                'destination_access_denied',
                `Google Drive authorization expired; please reconnect your account (${msg})`
              )
            }
            const retryComposed = createComposedRequestSignal(signal, timeoutMs)
            let retryRes: Response
            try {
              retryRes = await this.fetchFn(url, {
                ...init,
                headers: refreshedHeaders,
                signal: retryComposed.signal
              })
            } catch (retryErr) {
              if (signal?.aborted) {
                throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
              }
              lastError = retryComposed.didTimeout()
                ? new Error(`Google Drive request timed out after ${timeoutMs}ms`)
                : retryErr
              if (attempt === this.retryDelaysMs.length) {
                throw new BackupSnapshotError(
                  'destination_unavailable',
                  `Network failure during ${context}: ${(lastError as Error).message}`
                )
              }
              const delayMs = this.computeRetryDelayMs(attempt, null)
              this.onRetry?.({ attempt: attempt + 1, delayMs, context, status: null })
              await this.sleepFn(delayMs, signal)
              continue
            } finally {
              retryComposed.dispose()
            }
            if (retryRes.status === 401) {
              this.onAuthExpired?.(
                'Google Drive authorization expired; please reconnect your account.'
              )
              return retryRes
            }
            const retryCheck = await isRetryableHttpResponse(retryRes)
            if (!retryCheck.retryable || attempt === this.retryDelaysMs.length) {
              return retryRes
            }
            try {
              await retryRes.body?.cancel?.()
            } catch {
              // ignore body drain error
            }
            const delayMs = this.computeRetryDelayMs(attempt, retryRes)
            this.onRetry?.({ attempt: attempt + 1, delayMs, context, status: retryRes.status })
            await this.sleepFn(delayMs, signal)
            continue
          }
          this.onAuthExpired?.('Google Drive authorization expired; please reconnect your account.')
          return res
        }
        const check = await isRetryableHttpResponse(res)
        if (!check.retryable || attempt === this.retryDelaysMs.length) {
          return res
        }
        try {
          await res.body?.cancel?.()
        } catch {
          // ignore body drain error
        }
        const delayMs = this.computeRetryDelayMs(attempt, res)
        this.onRetry?.({ attempt: attempt + 1, delayMs, context, status: res.status })
        await this.sleepFn(delayMs, signal)
      } catch (err) {
        if (err instanceof BackupSnapshotError) throw err
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        lastError = composed.didTimeout()
          ? new Error(`Google Drive request timed out after ${timeoutMs}ms`)
          : err
        if (attempt === this.retryDelaysMs.length) {
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Network failure during ${context}: ${(lastError as Error).message}`
          )
        }
        const delayMs = this.computeRetryDelayMs(attempt, null)
        this.onRetry?.({ attempt: attempt + 1, delayMs, context, status: null })
        await this.sleepFn(delayMs, signal)
      } finally {
        composed.dispose()
      }
    }
    throw new BackupSnapshotError(
      'destination_unavailable',
      `Failed during ${context}: ${String(lastError)}`
    )
  }

  private async listChildren(
    parentId: string,
    extraQuery?: string,
    signal?: AbortSignal
  ): Promise<DriveFileMetadata[]> {
    const items: DriveFileMetadata[] = []
    let pageToken: string | undefined
    do {
      const qParts = [`'${escapeDriveQueryString(parentId)}' in parents`, 'trashed = false']
      if (extraQuery) qParts.push(extraQuery)
      const params = new URLSearchParams({
        q: qParts.join(' and '),
        fields: 'files(id,name,mimeType,size),nextPageToken',
        spaces: 'drive',
        pageSize: '1000'
      })
      if (pageToken) params.set('pageToken', pageToken)

      const res = await this.fetchWithRetry(
        `${this.apiBaseUrl}/files?${params.toString()}`,
        { method: 'GET', headers: await this.authHeaders() },
        'list Drive folder',
        signal
      )
      if (!res.ok) {
        await this.throwHttpError(res, 'list Drive folder')
      }
      const data = (await res.json()) as {
        files?: DriveFileMetadata[]
        nextPageToken?: string
      }
      if (Array.isArray(data.files)) {
        items.push(...data.files)
      }
      pageToken = data.nextPageToken
    } while (pageToken)
    return items
  }

  private async findSingleChild(
    parentId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<DriveFileMetadata | null> {
    const results = await this.listChildren(
      parentId,
      `name = '${escapeDriveQueryString(name)}'`,
      signal
    )
    if (results.length > 1) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Ambiguous duplicate Drive entries (${results.length}) found for "${name}" in parent "${parentId}"`
      )
    }
    return results[0] ?? null
  }

  private async findSingleFolder(
    parentId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const cacheKey = `${parentId}/${name}`
    const cached = this.folderCache.get(cacheKey)
    if (cached) return cached

    const existing = await this.listChildren(
      parentId,
      `name = '${escapeDriveQueryString(name)}' and mimeType = '${DRIVE_FOLDER_MIME_TYPE}'`,
      signal
    )
    if (existing.length > 1) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Ambiguous duplicate Drive folders (${existing.length}) found for "${name}" in parent "${parentId}"`
      )
    }
    if (existing[0]) {
      this.folderCache.set(cacheKey, existing[0].id)
      return existing[0].id
    }
    return null
  }

  private async allocateFileId(signal?: AbortSignal): Promise<string> {
    const pooled = this.pregeneratedIdPool.shift()
    if (pooled) return pooled

    const params = new URLSearchParams({
      count: '10',
      space: 'drive',
      type: 'files'
    })
    const res = await this.fetchWithRetry(
      `${this.apiBaseUrl}/files/generateIds?${params.toString()}`,
      { method: 'GET', headers: await this.authHeaders() },
      'generate Drive file IDs',
      signal
    )
    if (!res.ok) {
      await this.throwHttpError(res, 'generate Drive file IDs')
    }
    const data = (await res.json()) as { ids?: string[] }
    if (!Array.isArray(data.ids) || data.ids.length === 0) {
      throw new BackupSnapshotError(
        'destination_write_failed',
        'Google Drive files.generateIds returned no IDs'
      )
    }
    this.pregeneratedIdPool.push(...data.ids.slice(1))
    return data.ids[0]!
  }

  private async getFileMetadataById(
    fileId: string,
    signal?: AbortSignal
  ): Promise<DriveFileMetadata | null> {
    const params = new URLSearchParams({ fields: 'id,name,mimeType,size,trashed,parents' })
    const res = await this.fetchWithRetry(
      `${this.apiBaseUrl}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
      { method: 'GET', headers: await this.authHeaders() },
      `get Drive file metadata ${fileId}`,
      signal
    )
    if (res.status === 404) {
      return null
    }
    if (!res.ok) {
      await this.throwHttpError(res, `get Drive file metadata ${fileId}`)
    }
    const data = (await res.json()) as DriveFileMetadata & { trashed?: boolean }
    if (data.trashed) {
      return null
    }
    return data
  }

  private async ensureFolder(
    parentId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<string> {
    const existingId = await this.findSingleFolder(parentId, name, signal)
    if (existingId) return existingId

    const cacheKey = `${parentId}/${name}`
    const resourceKey = `folder:${cacheKey}`
    const savedState = this.uploadStateStore.get(resourceKey)
    if (savedState) {
      const direct = await this.getFileMetadataById(savedState.pregeneratedFileId, signal)
      if (direct) {
        this.folderCache.set(cacheKey, direct.id)
        this.uploadStateStore.delete(resourceKey)
        return direct.id
      }
    }

    const pregeneratedId = savedState?.pregeneratedFileId ?? (await this.allocateFileId(signal))
    if (!savedState) {
      this.uploadStateStore.set(resourceKey, {
        pregeneratedFileId: pregeneratedId,
        sessionUri: null,
        contentSha256: null,
        byteSize: null
      })
    }
    let attemptedFolderRefresh = false
    let forceRefreshNextAttempt = false
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      this.checkCancelled(signal)
      let res: Response | null = null
      let transientFailure = false
      let requestHeaders: Record<string, string>
      try {
        requestHeaders = await this.authHeaders(
          { 'Content-Type': 'application/json; charset=UTF-8' },
          forceRefreshNextAttempt
        )
      } catch (refreshErr) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        if (refreshErr instanceof BackupSnapshotError) {
          if (forceRefreshNextAttempt && refreshErr.code === 'destination_access_denied') {
            this.onAuthExpired?.(refreshErr.message)
          }
          throw refreshErr
        }
        if (forceRefreshNextAttempt) {
          const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
          this.onAuthExpired?.(`Google Drive authorization refresh failed: ${msg}`)
          throw new BackupSnapshotError(
            'destination_access_denied',
            `Google Drive authorization expired; please reconnect your account (${msg})`
          )
        }
        throw refreshErr
      } finally {
        forceRefreshNextAttempt = false
      }
      const composed = createComposedRequestSignal(signal, this.requestTimeoutMs)
      try {
        res = await this.fetchFn(`${this.apiBaseUrl}/files`, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify({
            id: pregeneratedId,
            name,
            mimeType: DRIVE_FOLDER_MIME_TYPE,
            parents: [parentId]
          }),
          signal: composed.signal
        })
      } catch (err) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        const effectiveErr = composed.didTimeout()
          ? new Error(`Google Drive request timed out after ${this.requestTimeoutMs}ms`)
          : err
        if (attempt === this.retryDelaysMs.length) {
          // Even on final attempt, check direct ID before failing
          const direct = await this.getFileMetadataById(pregeneratedId, signal)
          if (direct) {
            this.folderCache.set(cacheKey, direct.id)
            this.uploadStateStore.delete(resourceKey)
            return direct.id
          }
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Network failure creating Drive folder "${name}": ${(effectiveErr as Error).message}`
          )
        }
        transientFailure = true
      } finally {
        composed.dispose()
      }

      if (res && res.status === 401) {
        if (this.forceRefreshAccessToken && !attemptedFolderRefresh) {
          attemptedFolderRefresh = true
          forceRefreshNextAttempt = true
          try {
            await res.body?.cancel?.()
          } catch {
            // ignore
          }
          attempt -= 1
          continue
        }
        this.onAuthExpired?.('Google Drive authorization expired; please reconnect your account.')
        await this.throwHttpError(res, `create Drive folder "${name}"`)
      }

      if (res && res.ok) {
        const created = (await res.json()) as DriveFileMetadata
        this.folderCache.set(cacheKey, created.id)
        this.uploadStateStore.delete(resourceKey)
        return created.id
      }

      if (res && res.status === 409) {
        try {
          await res.body?.cancel?.()
        } catch {
          // ignore
        }
        const direct = await this.getFileMetadataById(pregeneratedId, signal)
        if (direct) {
          this.folderCache.set(cacheKey, direct.id)
          this.uploadStateStore.delete(resourceKey)
          return direct.id
        }
      }

      const resCheck = res ? await isRetryableHttpResponse(res) : { retryable: false }
      if (res && !resCheck.retryable) {
        await this.throwHttpError(res, `create Drive folder "${name}"`)
      }

      if (res) {
        try {
          await res.body?.cancel?.()
        } catch {
          // ignore
        }
      }

      // Lost response or retryable error: sleep first on rate limits to respect cooldown,
      // then reconcile pre-generated ID before retrying POST
      if (transientFailure || (res && resCheck.retryable)) {
        if (
          res &&
          (res.status === 403 || res.status === 429) &&
          attempt < this.retryDelaysMs.length
        ) {
          await this.sleepFn(this.computeRetryDelayMs(attempt, res), signal)
        }
        const direct = await this.getFileMetadataById(pregeneratedId, signal)
        if (direct) {
          this.folderCache.set(cacheKey, direct.id)
          this.uploadStateStore.delete(resourceKey)
          return direct.id
        }
        const reconciledId = await this.findSingleFolder(parentId, name, signal)
        if (reconciledId) {
          this.uploadStateStore.delete(resourceKey)
          return reconciledId
        }
        if (attempt === this.retryDelaysMs.length) {
          if (res) {
            await this.throwHttpError(res, `create Drive folder "${name}"`)
          }
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Failed to create Drive folder "${name}" after retries`
          )
        }
        if (!res || (res.status !== 403 && res.status !== 429)) {
          await this.sleepFn(this.computeRetryDelayMs(attempt, res), signal)
        }
      }
    }

    throw new BackupSnapshotError(
      'destination_unavailable',
      `Failed to create Drive folder "${name}"`
    )
  }

  private async downloadFileBytes(
    fileId: string,
    signal?: AbortSignal,
    cacheKeyToInvalidateOn404?: string
  ): Promise<Buffer> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      this.checkCancelled(signal)
      try {
        const res = await this.fetchWithRetry(
          `${this.apiBaseUrl}/files/${encodeURIComponent(fileId)}?alt=media`,
          { method: 'GET', headers: await this.authHeaders() },
          `download Drive file ${fileId}`,
          signal,
          this.transferTimeoutMs
        )
        if (!res.ok) {
          if (res.status === 404 && cacheKeyToInvalidateOn404) {
            this.evictCachedObjectByKey(cacheKeyToInvalidateOn404)
          }
          await this.throwHttpError(res, `download Drive file ${fileId}`)
        }
        const composed = createComposedRequestSignal(signal, this.transferTimeoutMs)
        let buf: Buffer
        let onBodyAbort: (() => void) | null = null
        try {
          buf = await new Promise<Buffer>((resolveBuf, rejectBuf) => {
            onBodyAbort = () => {
              void res.body?.cancel?.().catch(() => undefined)
              rejectBuf(
                composed.didTimeout()
                  ? new Error(`Google Drive download timed out after ${this.transferTimeoutMs}ms`)
                  : new Error('Google Drive download aborted')
              )
            }
            if (composed.signal.aborted) {
              onBodyAbort()
              return
            }
            composed.signal.addEventListener('abort', onBodyAbort, { once: true })
            res
              .arrayBuffer()
              .then((ab) => resolveBuf(Buffer.from(ab)))
              .catch(rejectBuf)
          })
        } catch (bodyErr) {
          if (signal?.aborted) {
            throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
          }
          lastError = composed.didTimeout()
            ? new Error(`Google Drive download timed out after ${this.transferTimeoutMs}ms`)
            : bodyErr
          if (attempt === this.retryDelaysMs.length) {
            throw new BackupSnapshotError(
              'destination_unavailable',
              `Interrupted download for Drive file ${fileId}: ${(lastError as Error).message}`
            )
          }
          const delayMs = this.computeRetryDelayMs(attempt, null)
          this.onRetry?.({
            attempt: attempt + 1,
            delayMs,
            context: `download Drive file ${fileId}`,
            status: null
          })
          await this.sleepFn(delayMs, signal)
          continue
        } finally {
          if (onBodyAbort) {
            composed.signal.removeEventListener('abort', onBodyAbort)
          }
          composed.dispose()
        }
        await this.rateLimiter.consume(buf.length, signal)
        return buf
      } catch (err) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        if (err instanceof BackupSnapshotError) {
          throw err
        }
        lastError = err
        if (attempt === this.retryDelaysMs.length) {
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Interrupted download for Drive file ${fileId}: ${(lastError as Error).message}`
          )
        }
        const delayMs = this.computeRetryDelayMs(attempt, null)
        this.onRetry?.({
          attempt: attempt + 1,
          delayMs,
          context: `download Drive file ${fileId}`,
          status: null
        })
        await this.sleepFn(delayMs, signal)
      }
    }
    throw new BackupSnapshotError(
      'destination_unavailable',
      `Interrupted download for Drive file ${fileId}: ${String(lastError)}`
    )
  }

  private async deleteFile(fileId: string, signal?: AbortSignal): Promise<void> {
    const res = await this.fetchWithRetry(
      `${this.apiBaseUrl}/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE', headers: await this.authHeaders() },
      `delete Drive file ${fileId}`,
      signal
    )
    if (!res.ok && res.status !== 404) {
      await this.throwHttpError(res, `delete Drive file ${fileId}`)
    }
  }

  private async uploadMultipart(
    parentId: string,
    name: string,
    data: Buffer,
    mimeType: string,
    existingFileId?: string,
    signal?: AbortSignal,
    reconcileOnLostCreate?: (existing: DriveFileMetadata) => Promise<boolean>,
    allowReusePriorIdOnHashChange = false
  ): Promise<DriveFileMetadata> {
    this.checkCancelled(signal)

    const contentSha256 = createHash('sha256').update(data).digest('hex')
    const resourceKey = `file:${parentId}/${name}`
    let pregeneratedId: string | undefined
    if (!existingFileId) {
      const savedState = this.uploadStateStore.get(resourceKey)
      if (
        savedState &&
        savedState.contentSha256 === contentSha256 &&
        savedState.byteSize === data.length
      ) {
        const direct = await this.getFileMetadataById(savedState.pregeneratedFileId, signal)
        if (
          direct &&
          direct.name === name &&
          (!direct.parents || direct.parents.includes(parentId)) &&
          Number(direct.size ?? -1) === data.length
        ) {
          this.committedFileIdCache.set(`${parentId}/${name}`, direct.id)
          this.uploadStateStore.delete(resourceKey)
          return direct
        }
        pregeneratedId = savedState.pregeneratedFileId
      } else {
        // Encrypted objects regenerate a fresh AES-GCM nonce on resume, changing contentSha256.
        // Only reuse a prior pregeneratedFileId when caller explicitly allows it AND name/parent/size match.
        if (allowReusePriorIdOnHashChange && savedState?.pregeneratedFileId) {
          const priorCommitted = await this.getFileMetadataById(
            savedState.pregeneratedFileId,
            signal
          )
          if (
            priorCommitted &&
            priorCommitted.name === name &&
            (!priorCommitted.parents || priorCommitted.parents.includes(parentId)) &&
            Number(priorCommitted.size ?? -1) === data.length
          ) {
            this.committedFileIdCache.set(`${parentId}/${name}`, priorCommitted.id)
            this.uploadStateStore.delete(resourceKey)
            return priorCommitted
          }
        }
        pregeneratedId = await this.allocateFileId(signal)
        this.uploadStateStore.set(resourceKey, {
          pregeneratedFileId: pregeneratedId,
          sessionUri: null,
          contentSha256,
          byteSize: data.length
        })
      }
    }

    const boundary = `pv_drive_boundary_${Date.now()}_${Math.random().toString(16).slice(2)}`
    const metadata = existingFileId
      ? { name, mimeType }
      : { id: pregeneratedId, name, parents: [parentId], mimeType }
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
        metadata
      )}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8'
    )
    const epilogue = Buffer.from(`\r\n--${boundary}--`, 'utf8')
    const body = Buffer.concat([preamble, data, epilogue])

    const url = existingFileId
      ? `${this.uploadBaseUrl}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart`
      : `${this.uploadBaseUrl}/files?uploadType=multipart`

    let attemptedMultipartRefresh = false
    let forceRefreshNextAttempt = false
    let bandwidthReserved = false
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      this.checkCancelled(signal)
      if (!bandwidthReserved) {
        this.bandwidthMeter?.reserveUploadBytes(data.length)
        await this.rateLimiter.consume(data.length, signal)
        bandwidthReserved = true
      }

      let requestHeaders: Record<string, string>
      try {
        requestHeaders = await this.authHeaders(
          {
            'Content-Type': `multipart/related; boundary=${boundary}`,
            'Content-Length': String(body.length)
          },
          forceRefreshNextAttempt
        )
      } catch (refreshErr) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        if (refreshErr instanceof BackupSnapshotError) {
          if (forceRefreshNextAttempt && refreshErr.code === 'destination_access_denied') {
            this.onAuthExpired?.(refreshErr.message)
          }
          throw refreshErr
        }
        if (forceRefreshNextAttempt) {
          const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
          this.onAuthExpired?.(`Google Drive authorization refresh failed: ${msg}`)
          throw new BackupSnapshotError(
            'destination_access_denied',
            `Google Drive authorization expired; please reconnect your account (${msg})`
          )
        }
        throw refreshErr
      } finally {
        forceRefreshNextAttempt = false
      }

      let res: Response | null = null
      let networkErr: unknown = null
      const composed = createComposedRequestSignal(signal, this.transferTimeoutMs)
      try {
        res = await this.fetchFn(url, {
          method: existingFileId ? 'PATCH' : 'POST',
          headers: requestHeaders,
          body: new Uint8Array(body),
          signal: composed.signal
        })
      } catch (err) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        networkErr = composed.didTimeout()
          ? new Error(`Google Drive upload timed out after ${this.transferTimeoutMs}ms`)
          : err
      } finally {
        composed.dispose()
      }

      if (res && res.status === 401) {
        if (this.forceRefreshAccessToken && !attemptedMultipartRefresh) {
          attemptedMultipartRefresh = true
          forceRefreshNextAttempt = true
          try {
            await res.body?.cancel?.()
          } catch {
            // ignore
          }
          attempt -= 1
          continue
        }
        this.onAuthExpired?.('Google Drive authorization expired; please reconnect your account.')
        await this.throwHttpError(res, `multipart upload "${name}"`)
      }

      bandwidthReserved = false

      if (res && res.ok) {
        this.uploadStateStore.delete(resourceKey)
        return (await res.json()) as DriveFileMetadata
      }

      if (res && res.status === 409 && pregeneratedId) {
        try {
          await res.body?.cancel?.()
        } catch {
          // ignore
        }
        const direct = await this.getFileMetadataById(pregeneratedId, signal)
        if (direct) {
          this.uploadStateStore.delete(resourceKey)
          return direct
        }
      }

      const resCheck = res ? await isRetryableHttpResponse(res) : { retryable: false }
      if (res && !resCheck.retryable) {
        await this.throwHttpError(res, `multipart upload "${name}"`)
      }

      if (res) {
        try {
          await res.body?.cancel?.()
        } catch {
          // ignore
        }
      }

      if (
        res &&
        (res.status === 403 || res.status === 429) &&
        attempt < this.retryDelaysMs.length
      ) {
        await this.sleepFn(this.computeRetryDelayMs(attempt, res), signal)
      }

      // If this was a create (POST), reconcile by pregeneratedId first (immune to delayed listing),
      // then by listing before retrying POST with the same pregeneratedId
      if (!existingFileId && pregeneratedId) {
        const direct = await this.getFileMetadataById(pregeneratedId, signal)
        if (direct) {
          this.uploadStateStore.delete(resourceKey)
          return direct
        }
        const existing = await this.findSingleChild(parentId, name, signal)
        if (existing) {
          if (reconcileOnLostCreate) {
            const matches = await reconcileOnLostCreate(existing)
            if (matches) {
              this.uploadStateStore.delete(resourceKey)
              return existing
            }
            throw new BackupSnapshotError(
              'destination_collision',
              `Conflicting Drive file "${name}" already exists after lost create response`
            )
          }
          // Safe overwrite via PATCH if caller didn't restrict collision
          this.uploadStateStore.delete(resourceKey)
          return this.uploadMultipart(parentId, name, data, mimeType, existing.id, signal)
        }
      }

      if (attempt === this.retryDelaysMs.length) {
        if (res) {
          await this.throwHttpError(res, `multipart upload "${name}"`)
        }
        throw new BackupSnapshotError(
          'destination_unavailable',
          `Network failure during multipart upload "${name}": ${String((networkErr as Error)?.message ?? networkErr)}`
        )
      }
      if (!res || (res.status !== 403 && res.status !== 429)) {
        await this.sleepFn(this.computeRetryDelayMs(attempt, res), signal)
      }
    }

    throw new BackupSnapshotError(
      'destination_write_failed',
      `Multipart upload "${name}" failed unexpectedly`
    )
  }

  private async initiateResumableSession(
    parentId: string,
    name: string,
    totalLength: number,
    mimeType: string,
    existingFileId?: string,
    pregeneratedId?: string,
    signal?: AbortSignal
  ): Promise<string> {
    const metadata = existingFileId
      ? { name, mimeType }
      : { ...(pregeneratedId ? { id: pregeneratedId } : {}), name, parents: [parentId], mimeType }
    const url = existingFileId
      ? `${this.uploadBaseUrl}/files/${encodeURIComponent(existingFileId)}?uploadType=resumable`
      : `${this.uploadBaseUrl}/files?uploadType=resumable`

    const res = await this.fetchWithRetry(
      url,
      {
        method: existingFileId ? 'PATCH' : 'POST',
        headers: await this.authHeaders({
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mimeType,
          'X-Upload-Content-Length': String(totalLength)
        }),
        body: JSON.stringify(metadata)
      },
      `initiate resumable upload "${name}"`,
      signal
    )
    if (!res.ok) {
      await this.throwHttpError(res, `initiate resumable upload "${name}"`)
    }
    const location = res.headers.get('location')
    if (!location) {
      throw new BackupSnapshotError(
        'destination_write_failed',
        `Google Drive resumable upload initiation for "${name}" omitted Location header`
      )
    }
    return location
  }

  private async queryResumableOffset(
    sessionUri: string,
    totalLength: number,
    signal?: AbortSignal
  ): Promise<{
    readonly active: boolean
    readonly nextOffset: number
    readonly completedFile?: DriveFileMetadata
  }> {
    const res = await this.fetchWithRetry(
      sessionUri,
      {
        method: 'PUT',
        headers: {
          'Content-Length': '0',
          'Content-Range': `bytes */${totalLength}`
        }
      },
      'query resumable upload status',
      signal
    )
    if (res.status === 404 || res.status === 410) {
      return { active: false, nextOffset: 0 }
    }
    if (res.status === 308) {
      const rangeEnd = parseDriveRangeEndByte(res.headers.get('range'))
      const nextOffset = rangeEnd === null ? 0 : Math.min(rangeEnd + 1, totalLength)
      return { active: true, nextOffset }
    }
    if (res.ok) {
      let completedFile: DriveFileMetadata | undefined
      try {
        const text = await res.text()
        if (text.trim().length > 0) {
          completedFile = JSON.parse(text) as DriveFileMetadata
        }
      } catch {
        // ignore if empty body
      }
      return { active: true, nextOffset: totalLength, completedFile }
    }
    await this.throwHttpError(res, 'query resumable upload status')
    throw new BackupSnapshotError('destination_unavailable', 'Unreachable')
  }

  private async verifyCommittedFile(
    parentId: string,
    name: string,
    expectedLength: number,
    expectedSha256: string,
    preferredFileId?: string,
    signal?: AbortSignal
  ): Promise<DriveFileMetadata | null> {
    const candidate =
      (preferredFileId ? await this.getFileMetadataById(preferredFileId, signal) : null) ??
      (await this.findSingleChild(parentId, name, signal))
    if (!candidate) {
      return null
    }
    if (candidate.size !== undefined && Number(candidate.size) !== expectedLength) {
      return null
    }
    const downloaded = await this.downloadFileBytes(candidate.id, signal)
    const actualSha = createHash('sha256').update(downloaded).digest('hex')
    if (downloaded.length !== expectedLength || actualSha !== expectedSha256) {
      return null
    }
    return candidate
  }

  private async uploadResumable(
    parentId: string,
    name: string,
    data: Buffer,
    mimeType: string,
    existingFileId?: string,
    signal?: AbortSignal,
    reconcileOnLostCreate?: (existing: DriveFileMetadata) => Promise<boolean>,
    allowReusePriorIdOnHashChange = false
  ): Promise<DriveFileMetadata> {
    if (data.length === 0) {
      return this.uploadMultipart(
        parentId,
        name,
        data,
        mimeType,
        existingFileId,
        signal,
        reconcileOnLostCreate,
        allowReusePriorIdOnHashChange
      )
    }

    const contentSha256 = createHash('sha256').update(data).digest('hex')
    const resourceKey = `file:${parentId}/${name}`
    const sessionKey = `${parentId}/${name}/${contentSha256}`
    const savedState = this.uploadStateStore.get(resourceKey)
    const stateMatchesBytes =
      savedState !== null &&
      savedState.contentSha256 === contentSha256 &&
      savedState.byteSize === data.length

    let pregeneratedId: string | undefined = existingFileId
      ? undefined
      : stateMatchesBytes
        ? savedState.pregeneratedFileId
        : undefined
    let sessionUri: string | undefined =
      (stateMatchesBytes ? (savedState.sessionUri ?? undefined) : undefined) ??
      this.sessionStore.get(sessionKey)
    let offset = 0

    if (
      allowReusePriorIdOnHashChange &&
      !existingFileId &&
      !pregeneratedId &&
      savedState?.pregeneratedFileId
    ) {
      // Encrypted chunks regenerate a fresh AES-GCM nonce on resume, changing contentSha256.
      // Only reuse when name, parent, and byte size match (caller explicitly opts in).
      const priorCommitted = await this.getFileMetadataById(savedState.pregeneratedFileId, signal)
      if (
        priorCommitted &&
        priorCommitted.name === name &&
        (!priorCommitted.parents || priorCommitted.parents.includes(parentId)) &&
        Number(priorCommitted.size ?? -1) === data.length
      ) {
        this.committedFileIdCache.set(`${parentId}/${name}`, priorCommitted.id)
        this.sessionStore.delete(sessionKey)
        this.uploadStateStore.delete(resourceKey)
        return priorCommitted
      }
    }

    if (!existingFileId && pregeneratedId) {
      const direct = await this.verifyCommittedFile(
        parentId,
        name,
        data.length,
        contentSha256,
        pregeneratedId,
        signal
      )
      if (direct) {
        this.sessionStore.delete(sessionKey)
        this.uploadStateStore.delete(resourceKey)
        return direct
      }
    }

    if (sessionUri) {
      const status = await this.queryResumableOffset(sessionUri, data.length, signal)
      if (!status.active) {
        this.sessionStore.delete(sessionKey)
        sessionUri = undefined
      } else if (status.nextOffset >= data.length) {
        if (status.completedFile?.id) {
          this.sessionStore.delete(sessionKey)
          this.uploadStateStore.delete(resourceKey)
          return status.completedFile
        }
        const verified = await this.verifyCommittedFile(
          parentId,
          name,
          data.length,
          contentSha256,
          existingFileId ?? pregeneratedId,
          signal
        )
        if (verified) {
          this.sessionStore.delete(sessionKey)
          this.uploadStateStore.delete(resourceKey)
          return verified
        }
        this.sessionStore.delete(sessionKey)
        sessionUri = undefined
      } else {
        offset = status.nextOffset
      }
    }

    if (!existingFileId && !pregeneratedId) {
      pregeneratedId = await this.allocateFileId(signal)
      this.uploadStateStore.set(resourceKey, {
        pregeneratedFileId: pregeneratedId,
        sessionUri: null,
        contentSha256,
        byteSize: data.length
      })
    }

    if (!sessionUri) {
      sessionUri = await this.initiateResumableSession(
        parentId,
        name,
        data.length,
        mimeType,
        existingFileId,
        pregeneratedId,
        signal
      )
      this.sessionStore.set(sessionKey, sessionUri)
      this.uploadStateStore.set(resourceKey, {
        pregeneratedFileId: pregeneratedId ?? existingFileId ?? '',
        sessionUri,
        contentSha256,
        byteSize: data.length
      })
      offset = 0
    }

    let noProgressAttempts = 0
    const maxNoProgressAttempts = this.retryDelaysMs.length

    while (offset < data.length) {
      this.checkCancelled(signal)
      const endExclusive = Math.min(offset + this.uploadChunkSizeBytes, data.length)
      const slice = data.subarray(offset, endExclusive)
      this.bandwidthMeter?.reserveUploadBytes(slice.length)
      await this.rateLimiter.consume(slice.length, signal)

      let res: Response | null = null
      let networkError: unknown = null
      const composed = createComposedRequestSignal(signal, this.transferTimeoutMs)
      try {
        res = await this.fetchFn(sessionUri, {
          method: 'PUT',
          headers: {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${offset}-${endExclusive - 1}/${data.length}`
          },
          body: new Uint8Array(slice),
          signal: composed.signal
        })
      } catch (err) {
        if (signal?.aborted) {
          composed.dispose()
          throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
        }
        networkError = composed.didTimeout()
          ? new Error(`Google Drive upload timed out after ${this.transferTimeoutMs}ms`)
          : err
      } finally {
        composed.dispose()
      }

      if (res && (res.status === 200 || res.status === 201)) {
        const committed = (await res.json()) as DriveFileMetadata
        if (committed?.id) {
          this.committedFileIdCache.set(`${parentId}/${name}`, committed.id)
        }
        this.sessionStore.delete(sessionKey)
        this.uploadStateStore.delete(resourceKey)
        return committed
      }

      if (res && res.status === 409) {
        const conflictCommitted = await this.verifyCommittedFile(
          parentId,
          name,
          data.length,
          contentSha256,
          existingFileId ?? pregeneratedId,
          signal
        )
        if (conflictCommitted) {
          this.committedFileIdCache.set(`${parentId}/${name}`, conflictCommitted.id)
          this.sessionStore.delete(sessionKey)
          this.uploadStateStore.delete(resourceKey)
          return conflictCommitted
        }
        if (reconcileOnLostCreate) {
          const existingCandidate = await this.findSingleChild(parentId, name, signal)
          if (existingCandidate && (await reconcileOnLostCreate(existingCandidate))) {
            this.committedFileIdCache.set(`${parentId}/${name}`, existingCandidate.id)
            this.sessionStore.delete(sessionKey)
            this.uploadStateStore.delete(resourceKey)
            return existingCandidate
          }
        }
      }

      if (res && res.status === 308) {
        const rangeEnd = parseDriveRangeEndByte(res.headers.get('range'))
        const confirmedOffset = rangeEnd === null ? 0 : Math.min(rangeEnd + 1, data.length)
        // A 308 is never terminal completion even when Range reaches the final byte.
        // Only accept if we independently verify the committed file; otherwise treat as no-progress.
        if (confirmedOffset >= data.length) {
          const verified = await this.verifyCommittedFile(
            parentId,
            name,
            data.length,
            contentSha256,
            existingFileId ?? pregeneratedId,
            signal
          )
          if (verified) {
            this.sessionStore.delete(sessionKey)
            this.uploadStateStore.delete(resourceKey)
            return verified
          }
          noProgressAttempts += 1
          if (noProgressAttempts > maxNoProgressAttempts) {
            throw new BackupSnapshotError(
              'destination_unavailable',
              `Google Drive resumable upload returned 308 at final byte without committing "${name}"`
            )
          }
          await this.sleepFn(this.computeRetryDelayMs(noProgressAttempts - 1, res), signal)
          continue
        }
        if (confirmedOffset > offset) {
          noProgressAttempts = 0
          offset = confirmedOffset
          continue
        }
        // Server returned 308 without advancing offset (e.g. missing Range header)
        noProgressAttempts += 1
        if (noProgressAttempts > maxNoProgressAttempts) {
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Google Drive resumable upload made no progress for "${name}" at byte ${offset}`
          )
        }
        offset = confirmedOffset
        await this.sleepFn(this.computeRetryDelayMs(noProgressAttempts - 1, res), signal)
        continue
      }

      if (res && (res.status === 404 || res.status === 410)) {
        // Final PUT may have committed right before the session closed; ALWAYS check before deleting state!
        const verifiedOnExpiry = await this.verifyCommittedFile(
          parentId,
          name,
          data.length,
          contentSha256,
          existingFileId ?? pregeneratedId,
          signal
        )
        if (verifiedOnExpiry) {
          this.committedFileIdCache.set(`${parentId}/${name}`, verifiedOnExpiry.id)
          this.sessionStore.delete(sessionKey)
          this.uploadStateStore.delete(resourceKey)
          return verifiedOnExpiry
        }
        if (reconcileOnLostCreate) {
          const existingCandidate = await this.findSingleChild(parentId, name, signal)
          if (existingCandidate && (await reconcileOnLostCreate(existingCandidate))) {
            this.committedFileIdCache.set(`${parentId}/${name}`, existingCandidate.id)
            this.sessionStore.delete(sessionKey)
            this.uploadStateStore.delete(resourceKey)
            return existingCandidate
          }
        }
        this.sessionStore.delete(sessionKey)
        throw new BackupSnapshotError(
          'destination_unavailable',
          `Google Drive resumable upload session expired (${res.status}) for "${name}"`
        )
      }

      const resCheck = res ? await isRetryableHttpResponse(res) : { retryable: false }
      if (networkError !== null || (res && resCheck.retryable)) {
        noProgressAttempts += 1
        if (
          res &&
          (res.status === 403 || res.status === 429) &&
          noProgressAttempts <= maxNoProgressAttempts
        ) {
          await this.sleepFn(this.computeRetryDelayMs(noProgressAttempts - 1, res), signal)
        }
        const recovery = await this.queryResumableOffset(sessionUri, data.length, signal)
        if (!recovery.active) {
          const verifiedOnLost = await this.verifyCommittedFile(
            parentId,
            name,
            data.length,
            contentSha256,
            existingFileId ?? pregeneratedId,
            signal
          )
          if (verifiedOnLost) {
            this.committedFileIdCache.set(`${parentId}/${name}`, verifiedOnLost.id)
            this.sessionStore.delete(sessionKey)
            this.uploadStateStore.delete(resourceKey)
            return verifiedOnLost
          }
          if (reconcileOnLostCreate) {
            const existingCandidate = await this.findSingleChild(parentId, name, signal)
            if (existingCandidate && (await reconcileOnLostCreate(existingCandidate))) {
              this.committedFileIdCache.set(`${parentId}/${name}`, existingCandidate.id)
              this.sessionStore.delete(sessionKey)
              this.uploadStateStore.delete(resourceKey)
              return existingCandidate
            }
          }
          this.sessionStore.delete(sessionKey)
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Google Drive resumable upload session lost for "${name}"`
          )
        }
        if (recovery.nextOffset >= data.length) {
          if (recovery.completedFile?.id) {
            this.sessionStore.delete(sessionKey)
            this.uploadStateStore.delete(resourceKey)
            return recovery.completedFile
          }
          const verified = await this.verifyCommittedFile(
            parentId,
            name,
            data.length,
            contentSha256,
            existingFileId ?? pregeneratedId,
            signal
          )
          if (verified) {
            this.sessionStore.delete(sessionKey)
            this.uploadStateStore.delete(resourceKey)
            return verified
          }
        }
        if (recovery.nextOffset > offset && recovery.nextOffset < data.length) {
          noProgressAttempts = 0
          offset = recovery.nextOffset
          continue
        }
        if (noProgressAttempts > maxNoProgressAttempts) {
          if (res) {
            await this.throwHttpError(res, `resumable upload "${name}"`)
          }
          throw new BackupSnapshotError(
            'destination_unavailable',
            `Google Drive resumable upload failed after ${maxNoProgressAttempts} no-progress retries for "${name}": ${String((networkError as Error)?.message ?? networkError)}`
          )
        }
        if (recovery.nextOffset < data.length) {
          offset = recovery.nextOffset
        }
        if (!res || (res.status !== 403 && res.status !== 429)) {
          await this.sleepFn(this.computeRetryDelayMs(noProgressAttempts - 1, res), signal)
        }
        continue
      }

      if (res) {
        await this.throwHttpError(res, `resumable upload "${name}"`)
      }
    }

    throw new BackupSnapshotError(
      'destination_write_failed',
      `Resumable upload loop terminated unexpectedly for "${name}"`
    )
  }

  private async uploadFile(
    parentId: string,
    name: string,
    data: Buffer,
    mimeType: string,
    existingFileId?: string,
    signal?: AbortSignal,
    reconcileOnLostCreate?: (existing: DriveFileMetadata) => Promise<boolean>,
    allowReusePriorIdOnHashChange = false
  ): Promise<DriveFileMetadata> {
    if (data.length >= this.resumableThresholdBytes && data.length > 0) {
      return this.uploadResumable(
        parentId,
        name,
        data,
        mimeType,
        existingFileId,
        signal,
        reconcileOnLostCreate,
        allowReusePriorIdOnHashChange
      )
    }
    return this.uploadMultipart(
      parentId,
      name,
      data,
      mimeType,
      existingFileId,
      signal,
      reconcileOnLostCreate,
      allowReusePriorIdOnHashChange
    )
  }

  public async ensureRepositoryLayout(): Promise<void> {
    await this.ensureFolder(this.rootFolderId, BACKUP_OBJECTS_DIR)
    await this.ensureFolder(this.rootFolderId, BACKUP_SNAPSHOTS_DIR)
  }

  public async readRepositoryIdentity(): Promise<BackupRepositoryIdentityV1 | null> {
    const file = await this.findSingleChild(this.rootFolderId, BACKUP_REPO_IDENTITY_FILE)
    if (!file) return null
    const bytes = await this.downloadFileBytes(file.id)
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch (err) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Invalid Drive repository.json: ${(err as Error).message}`
      )
    }
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'formatVersion' in parsed &&
      (parsed as { formatVersion?: unknown }).formatVersion !== BACKUP_FORMAT_VERSION
    ) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Unsupported backup formatVersion: ${String((parsed as { formatVersion?: unknown }).formatVersion)}`
      )
    }
    const result = BackupRepositoryIdentityV1Schema.safeParse(parsed)
    if (!result.success) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Schema-invalid Drive repository.json: ${result.error.message}`
      )
    }
    return result.data
  }

  public async writeRepositoryIdentity(
    identity: BackupRepositoryIdentityV1,
    signal?: AbortSignal
  ): Promise<void> {
    const validated = BackupRepositoryIdentityV1Schema.parse(identity)
    if (validated.encryptionMode !== 'aes-256-gcm-v1') {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Google Drive transport requires aes-256-gcm-v1 encryption (got "${validated.encryptionMode}")`
      )
    }
    const existing = await this.findSingleChild(
      this.rootFolderId,
      BACKUP_REPO_IDENTITY_FILE,
      signal
    )
    if (existing) {
      throw new BackupSnapshotError('destination_collision', 'Drive repository.json already exists')
    }
    const bytes = Buffer.from(JSON.stringify(validated, null, 2), 'utf8')
    await this.uploadFile(
      this.rootFolderId,
      BACKUP_REPO_IDENTITY_FILE,
      bytes,
      'application/json',
      undefined,
      signal,
      async (found) => {
        const downloaded = await this.downloadFileBytes(found.id, signal)
        const parsed = BackupRepositoryIdentityV1Schema.safeParse(
          JSON.parse(downloaded.toString('utf8'))
        )
        return parsed.success && parsed.data.repositoryId === validated.repositoryId
      }
    )
  }

  private invalidatePrefixListing(prefixFolderId: string): void {
    this.prefixListingCache.delete(prefixFolderId)
    this.prefixListingInFlight.delete(prefixFolderId)
  }

  private evictCachedObject(parentId: string, name: string): void {
    this.committedFileIdCache.delete(`${parentId}/${name}`)
    this.invalidatePrefixListing(parentId)
  }

  private evictCachedObjectByKey(cacheKey: string): void {
    this.committedFileIdCache.delete(cacheKey)
    const slashIdx = cacheKey.indexOf('/')
    if (slashIdx > 0) {
      const parentId = cacheKey.slice(0, slashIdx)
      this.invalidatePrefixListing(parentId)
    }
  }

  private upsertPrefixCacheEntry(parentId: string, file: DriveFileMetadata): void {
    this.committedFileIdCache.set(`${parentId}/${file.name}`, file.id)
    const byName = this.prefixListingCache.get(parentId)
    if (byName) {
      byName.set(file.name, [file])
    }
  }

  private async ensurePrefixListingLoaded(
    prefixFolderId: string,
    signal?: AbortSignal
  ): Promise<Map<string, DriveFileMetadata[]>> {
    const existing = this.prefixListingCache.get(prefixFolderId)
    if (existing) {
      return existing
    }
    const inFlight = this.prefixListingInFlight.get(prefixFolderId)
    if (inFlight) {
      return inFlight
    }
    const slot: { promise: Promise<Map<string, DriveFileMetadata[]>> | null } = { promise: null }
    const loadPromise = (async () => {
      const items = await this.listChildren(prefixFolderId, undefined, signal)
      const byName = new Map<string, DriveFileMetadata[]>()
      for (const item of items) {
        if (item.mimeType === DRIVE_FOLDER_MIME_TYPE) continue
        const bucket = byName.get(item.name)
        if (bucket) {
          bucket.push(item)
        } else {
          byName.set(item.name, [item])
        }
      }
      if (this.prefixListingInFlight.get(prefixFolderId) === slot.promise) {
        this.prefixListingCache.set(prefixFolderId, byName)
      }
      return byName
    })().finally(() => {
      if (this.prefixListingInFlight.get(prefixFolderId) === slot.promise) {
        this.prefixListingInFlight.delete(prefixFolderId)
      }
    })
    slot.promise = loadPromise
    this.prefixListingInFlight.set(prefixFolderId, loadPromise)
    return loadPromise
  }

  private async findOrReconcileChild(
    parentId: string,
    name: string,
    signal?: AbortSignal
  ): Promise<DriveFileMetadata | null> {
    if (this.objectPrefixFolderIds.has(parentId)) {
      if (!this.prefixLookupSeen.has(parentId)) {
        this.prefixLookupSeen.add(parentId)
        const listed = await this.findSingleChild(parentId, name, signal)
        if (listed) {
          this.committedFileIdCache.set(`${parentId}/${name}`, listed.id)
          return listed
        }
        const resourceKey = `file:${parentId}/${name}`
        const candidateId =
          this.committedFileIdCache.get(`${parentId}/${name}`) ??
          this.uploadStateStore.get(resourceKey)?.pregeneratedFileId
        if (!candidateId) {
          return null
        }
        const direct = await this.getFileMetadataById(candidateId, signal)
        if (direct && (!direct.parents || direct.parents.includes(parentId))) {
          this.committedFileIdCache.set(`${parentId}/${name}`, direct.id)
          return direct
        }
        this.evictCachedObject(parentId, name)
        return null
      }

      const byName = await this.ensurePrefixListingLoaded(parentId, signal)
      const matches = byName.get(name)
      if (matches && matches.length > 1) {
        throw new BackupSnapshotError(
          'destination_corrupt',
          `Ambiguous duplicate Drive entries (${matches.length}) found for "${name}" in parent "${parentId}"`
        )
      }
      if (matches && matches.length === 1) {
        const found = matches[0]!
        this.committedFileIdCache.set(`${parentId}/${name}`, found.id)
        return found
      }
      const resourceKey = `file:${parentId}/${name}`
      const candidateId =
        this.committedFileIdCache.get(`${parentId}/${name}`) ??
        this.uploadStateStore.get(resourceKey)?.pregeneratedFileId
      if (!candidateId) {
        return null
      }
      const direct = await this.getFileMetadataById(candidateId, signal)
      if (direct && (!direct.parents || direct.parents.includes(parentId))) {
        this.upsertPrefixCacheEntry(parentId, direct)
        return direct
      }
      this.evictCachedObject(parentId, name)
      return null
    }

    const listed = await this.findSingleChild(parentId, name, signal)
    if (listed) {
      this.committedFileIdCache.set(`${parentId}/${name}`, listed.id)
      return listed
    }
    const resourceKey = `file:${parentId}/${name}`
    const candidateId =
      this.committedFileIdCache.get(`${parentId}/${name}`) ??
      this.uploadStateStore.get(resourceKey)?.pregeneratedFileId
    if (!candidateId) {
      return null
    }
    const direct = await this.getFileMetadataById(candidateId, signal)
    if (direct) {
      this.committedFileIdCache.set(`${parentId}/${name}`, direct.id)
      return direct
    }
    return null
  }

  public async statObject(
    objectId: string,
    signal?: AbortSignal
  ): Promise<{ exists: boolean; byteSize: number }> {
    const lower = this.assertSafeObjectId(objectId)
    const objectsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_OBJECTS_DIR,
      signal
    )
    if (!objectsFolderId) return { exists: false, byteSize: 0 }
    const prefixFolderId = await this.findSingleFolder(objectsFolderId, lower.slice(0, 2), signal)
    if (!prefixFolderId) return { exists: false, byteSize: 0 }
    this.objectPrefixFolderIds.add(prefixFolderId)
    const file = await this.findOrReconcileChild(prefixFolderId, `${lower}.pvchunk`, signal)
    if (!file) return { exists: false, byteSize: 0 }
    return { exists: true, byteSize: Number(file.size ?? 0) }
  }

  public async readObject(objectId: string, signal?: AbortSignal): Promise<Buffer> {
    const lower = this.assertSafeObjectId(objectId)
    const objectsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_OBJECTS_DIR,
      signal
    )
    if (!objectsFolderId) {
      throw new BackupSnapshotError('destination_corrupt', `Missing backup object ${lower}`)
    }
    const prefixFolderId = await this.findSingleFolder(objectsFolderId, lower.slice(0, 2), signal)
    if (!prefixFolderId) {
      throw new BackupSnapshotError('destination_corrupt', `Missing backup object ${lower}`)
    }
    this.objectPrefixFolderIds.add(prefixFolderId)
    const fileName = `${lower}.pvchunk`
    const cachedKey = `${prefixFolderId}/${fileName}`
    const cachedId = this.committedFileIdCache.get(cachedKey)
    if (cachedId) {
      const direct = await this.getFileMetadataById(cachedId, signal)
      if (direct && (!direct.parents || direct.parents.includes(prefixFolderId))) {
        return this.downloadFileBytes(direct.id, signal, cachedKey)
      }
      this.evictCachedObject(prefixFolderId, fileName)
    }
    const file = await this.findOrReconcileChild(prefixFolderId, fileName, signal)
    if (!file) {
      throw new BackupSnapshotError('destination_corrupt', `Missing backup object ${lower}`)
    }
    return this.downloadFileBytes(file.id, signal, cachedKey)
  }

  public async writeObjectAtomic(
    objectId: string,
    data: Buffer,
    _jobId: string,
    options?: { readonly replaceIfCorrupt?: boolean; readonly signal?: AbortSignal }
  ): Promise<void> {
    const lower = this.assertSafeObjectId(objectId)
    await this.hooks?.onBeforeChunkWrite?.(lower)
    const objectsFolderId = await this.ensureFolder(
      this.rootFolderId,
      BACKUP_OBJECTS_DIR,
      options?.signal
    )
    const prefixFolderId = await this.ensureFolder(
      objectsFolderId,
      lower.slice(0, 2),
      options?.signal
    )
    this.objectPrefixFolderIds.add(prefixFolderId)
    const fileName = `${lower}.pvchunk`
    let existing: DriveFileMetadata | null
    if (options?.replaceIfCorrupt) {
      // Invalidate cached IDs and prefix listing and query Drive directly so we never upload duplicate chunks.
      this.evictCachedObject(prefixFolderId, fileName)
      existing = await this.findSingleChild(prefixFolderId, fileName, options?.signal)
    } else {
      existing = await this.findOrReconcileChild(prefixFolderId, fileName, options?.signal)
    }
    if (existing && !options?.replaceIfCorrupt) {
      this.upsertPrefixCacheEntry(prefixFolderId, existing)
      return
    }
    const uploaded = await this.uploadFile(
      prefixFolderId,
      fileName,
      data,
      'application/octet-stream',
      existing?.id,
      options?.signal,
      undefined,
      !options?.replaceIfCorrupt
    )
    if (uploaded?.id) {
      this.upsertPrefixCacheEntry(prefixFolderId, uploaded)
    }
    await this.hooks?.onAfterChunkWrite?.(lower)
  }

  private computeSnapshotOwnerHash(marker: BackupSnapshotInProgressMarkerV1): string {
    return createHash('sha256')
      .update(`${marker.jobId}:${marker.snapshotId}:${marker.repositoryId}`)
      .digest('hex')
  }

  private async uploadInProgressMarkerFile(
    snapFolderId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(marker, null, 2), 'utf8')
    await this.uploadFile(
      snapFolderId,
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
      bytes,
      'application/json',
      undefined,
      signal,
      async (found) => {
        const downloaded = await this.downloadFileBytes(found.id, signal)
        const parsed = BackupSnapshotInProgressMarkerV1Schema.safeParse(
          JSON.parse(downloaded.toString('utf8'))
        )
        return (
          parsed.success &&
          parsed.data.jobId === marker.jobId &&
          parsed.data.snapshotId === marker.snapshotId &&
          parsed.data.repositoryId === marker.repositoryId
        )
      }
    )
  }

  public async writeSnapshotInProgress(
    snapshotId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.ensureFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    const existingSnapFolder = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (existingSnapFolder) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Snapshot directory "${snapshotId}" already exists on Google Drive`
      )
    }
    const snapFolderId = await this.ensureFolder(snapshotsFolderId, snapshotId, signal)
    const ownerKey = `snapshot_owner:${snapshotsFolderId}/${snapshotId}`
    this.uploadStateStore.set(ownerKey, {
      pregeneratedFileId: snapFolderId,
      sessionUri: null,
      contentSha256: this.computeSnapshotOwnerHash(marker),
      byteSize: null
    })
    await this.uploadInProgressMarkerFile(snapFolderId, marker, signal)
    this.uploadStateStore.delete(ownerKey)
  }

  public async claimOrResumeSnapshotInProgress(
    snapshotId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.ensureFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    const snapFolderId = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (!snapFolderId) {
      await this.writeSnapshotInProgress(snapshotId, marker, signal)
      return
    }
    const completeFile = await this.findSingleChild(
      snapFolderId,
      BACKUP_SNAPSHOT_COMPLETE_FILE,
      signal
    )
    if (completeFile) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": complete.json already exists`
      )
    }
    const markerFile = await this.findSingleChild(
      snapFolderId,
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
      signal
    )
    if (!markerFile) {
      const ownerKey = `snapshot_owner:${snapshotsFolderId}/${snapshotId}`
      const ownerState = this.uploadStateStore.get(ownerKey)
      const expectedOwnerHash = this.computeSnapshotOwnerHash(marker)
      const children = await this.listChildren(snapFolderId, undefined, signal)
      if (
        ownerState !== null &&
        ownerState.pregeneratedFileId === snapFolderId &&
        ownerState.contentSha256 === expectedOwnerHash &&
        children.length === 0
      ) {
        await this.uploadInProgressMarkerFile(snapFolderId, marker, signal)
        this.uploadStateStore.delete(ownerKey)
        return
      }
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": missing .pv-snapshot-in-progress.json`
      )
    }
    const bytes = await this.downloadFileBytes(markerFile.id, signal)
    let existing: BackupSnapshotInProgressMarkerV1
    try {
      existing = BackupSnapshotInProgressMarkerV1Schema.parse(JSON.parse(bytes.toString('utf8')))
    } catch (err) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": invalid ownership marker (${(err as Error).message})`
      )
    }
    if (
      existing.jobId !== marker.jobId ||
      existing.snapshotId !== marker.snapshotId ||
      existing.repositoryId !== marker.repositoryId
    ) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": snapshot directory is owned by another job/repository`
      )
    }
  }

  public async readSnapshotInProgressMarker(
    snapshotId: string,
    signal?: AbortSignal
  ): Promise<BackupSnapshotInProgressMarkerV1 | null> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    if (!snapshotsFolderId) return null
    const snapFolderId = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (!snapFolderId) return null
    const markerFile = await this.findSingleChild(
      snapFolderId,
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
      signal
    )
    if (!markerFile) return null
    const bytes = await this.downloadFileBytes(markerFile.id, signal)
    return BackupSnapshotInProgressMarkerV1Schema.parse(JSON.parse(bytes.toString('utf8')))
  }

  public async removeSnapshotInProgress(snapshotId: string, signal?: AbortSignal): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    if (!snapshotsFolderId) return
    const snapFolderId = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (!snapFolderId) return
    const markerFile = await this.findSingleChild(
      snapFolderId,
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
      signal
    )
    if (markerFile) {
      await this.deleteFile(markerFile.id, signal)
    }
  }

  public async hasSnapshotInProgress(snapshotId: string, signal?: AbortSignal): Promise<boolean> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    if (!snapshotsFolderId) return false
    const snapFolderId = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (!snapFolderId) return false
    const markerFile = await this.findSingleChild(
      snapFolderId,
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
      signal
    )
    return markerFile !== null
  }

  public async writeSnapshotManifest(
    snapshotId: string,
    manifestBytes: Buffer,
    _jobId: string,
    signal?: AbortSignal,
    fileName = BACKUP_SNAPSHOT_MANIFEST_FILE
  ): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    await this.hooks?.onBeforeSnapshotManifest?.(snapshotId)
    const snapshotsFolderId = await this.ensureFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    const snapFolderId = await this.ensureFolder(snapshotsFolderId, snapshotId, signal)
    const existing = await this.findSingleChild(snapFolderId, fileName, signal)
    const uploaded = await this.uploadFile(
      snapFolderId,
      fileName,
      manifestBytes,
      fileName.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      existing?.id,
      signal
    )
    if (uploaded?.id) {
      this.committedFileIdCache.set(`${snapFolderId}/${fileName}`, uploaded.id)
    }
  }

  public async readSnapshotManifest(
    snapshotId: string,
    signal?: AbortSignal,
    fileName = BACKUP_SNAPSHOT_MANIFEST_FILE
  ): Promise<Buffer | null> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    if (!snapshotsFolderId) return null
    const snapFolderId = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (!snapFolderId) return null
    const file = await this.findOrReconcileChild(snapFolderId, fileName, signal)
    if (!file) return null
    return this.downloadFileBytes(file.id, signal)
  }

  public async readSnapshotCompleteMarker(
    snapshotId: string,
    signal?: AbortSignal
  ): Promise<BackupSnapshotCompleteMarkerV1 | null> {
    this.assertSafeSnapshotId(snapshotId)
    const snapshotsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    if (!snapshotsFolderId) return null
    const snapFolderId = await this.findSingleFolder(snapshotsFolderId, snapshotId, signal)
    if (!snapFolderId) return null
    const file = await this.findSingleChild(snapFolderId, BACKUP_SNAPSHOT_COMPLETE_FILE, signal)
    if (!file) return null
    const bytes = await this.downloadFileBytes(file.id, signal)
    return BackupSnapshotCompleteMarkerV1Schema.parse(JSON.parse(bytes.toString('utf8')))
  }

  public async writeSnapshotCompleteMarker(
    snapshotId: string,
    marker: BackupSnapshotCompleteMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    const validated = BackupSnapshotCompleteMarkerV1Schema.parse(marker)
    await this.hooks?.onBeforeCompleteMarker?.(snapshotId)
    const snapshotsFolderId = await this.ensureFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    const snapFolderId = await this.ensureFolder(snapshotsFolderId, snapshotId, signal)
    const existing = await this.findSingleChild(snapFolderId, BACKUP_SNAPSHOT_COMPLETE_FILE, signal)
    if (existing) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Snapshot "${snapshotId}" complete.json already exists on Google Drive`
      )
    }
    const bytes = Buffer.from(JSON.stringify(validated, null, 2), 'utf8')
    await this.uploadFile(
      snapFolderId,
      BACKUP_SNAPSHOT_COMPLETE_FILE,
      bytes,
      'application/json',
      undefined,
      signal,
      async (found) => {
        const downloaded = await this.downloadFileBytes(found.id, signal)
        const parsed = BackupSnapshotCompleteMarkerV1Schema.safeParse(
          JSON.parse(downloaded.toString('utf8'))
        )
        return (
          parsed.success &&
          parsed.data.snapshotId === validated.snapshotId &&
          parsed.data.repositoryId === validated.repositoryId &&
          parsed.data.manifestSha256 === validated.manifestSha256 &&
          parsed.data.completedAtMs === validated.completedAtMs
        )
      }
    )
  }

  public async listSnapshotIds(signal?: AbortSignal): Promise<string[]> {
    const snapshotsFolderId = await this.findSingleFolder(
      this.rootFolderId,
      BACKUP_SNAPSHOTS_DIR,
      signal
    )
    if (!snapshotsFolderId) return []
    const children = await this.listChildren(
      snapshotsFolderId,
      `mimeType = '${DRIVE_FOLDER_MIME_TYPE}'`,
      signal
    )
    const seen = new Set<string>()
    for (const child of children) {
      if (seen.has(child.name)) {
        throw new BackupSnapshotError(
          'destination_corrupt',
          `Ambiguous duplicate snapshot folders found on Google Drive for "${child.name}"`
        )
      }
      seen.add(child.name)
    }
    return children.map((c) => c.name)
  }

  public async cleanupTempDir(): Promise<void> {
    // Google Drive resumable sessions are server-managed; no remote temp folder to clean up.
  }
}
