/**
 * Personal Vault — Stage 8B Slice 3: Google Drive Auth & Folder Service
 *
 * Manages OAuth 2.0 sign-in, token refresh, encrypted token storage (via Electron
 * `safeStorage` or an injected store), expired-authorization state, and Drive
 * backup folder listing/creation. OAuth tokens are strictly kept in the main
 * process and are never returned to the renderer or written to logs.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { shell } from 'electron'
import { z } from 'zod'
import { BackupSnapshotError } from './errors'
import {
  GOOGLE_DRIVE_API_BASE_URL,
  isDriveQuotaExceededBody,
  isDriveRateLimitBody,
  parseRetryAfterSeconds
} from './google-drive-transport'

const GOOGLE_OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo'
const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'

declare const __PV_BUILD_GOOGLE_CLIENT_ID__: string | undefined
declare const __PV_BUILD_GOOGLE_CLIENT_SECRET__: string | undefined

export function resolveConfiguredGoogleClientId(
  explicit?: string,
  envVal: string | undefined = process.env.PV_GOOGLE_CLIENT_ID,
  buildDefault: string | undefined = typeof __PV_BUILD_GOOGLE_CLIENT_ID__ === 'string'
    ? __PV_BUILD_GOOGLE_CLIENT_ID__
    : undefined
): string | undefined {
  const pick = (v?: string): string | undefined => {
    const t = v?.trim()
    return t ? t : undefined
  }
  return pick(explicit) ?? pick(envVal) ?? pick(buildDefault)
}

export function resolveConfiguredGoogleClientSecret(
  explicit?: string,
  envVal: string | undefined = process.env.PV_GOOGLE_CLIENT_SECRET,
  buildDefault: string | undefined = typeof __PV_BUILD_GOOGLE_CLIENT_SECRET__ === 'string'
    ? __PV_BUILD_GOOGLE_CLIENT_SECRET__
    : undefined
): string | undefined {
  const pick = (v?: string): string | undefined => {
    const t = v?.trim()
    return t ? t : undefined
  }
  return pick(explicit) ?? pick(envVal) ?? pick(buildDefault)
}

export function hasRequiredDriveFileScope(scopeRaw: string | undefined): boolean {
  if (typeof scopeRaw !== 'string') return false
  return scopeRaw.trim().split(/\s+/).includes(GOOGLE_DRIVE_FILE_SCOPE)
}

export function classifyDriveForbiddenReason(
  bodyText: string
): 'insufficient_scope' | 'api_disabled' | 'other' {
  const candidates: string[] = []
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        status?: string
        message?: string
        errors?: Array<{ reason?: string; message?: string }>
        details?: Array<{ reason?: string }>
      }
    }
    if (parsed.error?.status) candidates.push(parsed.error.status)
    if (parsed.error?.message) candidates.push(parsed.error.message)
    for (const item of parsed.error?.errors ?? []) {
      if (item.reason) candidates.push(item.reason)
      if (item.message) candidates.push(item.message)
    }
    for (const detail of parsed.error?.details ?? []) {
      if (detail.reason) candidates.push(detail.reason)
    }
  } catch {
    // non-JSON error body; fall through to raw substring check
  }
  candidates.push(bodyText)
  const hay = candidates.join(' ').toLowerCase()
  if (
    hay.includes('insufficientpermissions') ||
    hay.includes('access_token_scope_insufficient') ||
    hay.includes('insufficient authentication scopes')
  ) {
    return 'insufficient_scope'
  }
  if (
    hay.includes('accessnotconfigured') ||
    hay.includes('service_disabled') ||
    hay.includes('has not been used in project')
  ) {
    return 'api_disabled'
  }
  return 'other'
}

export type GoogleDriveAuthStatusState = 'disconnected' | 'connected' | 'expired'

export interface GoogleDriveAccountStatus {
  readonly status: GoogleDriveAuthStatusState
  readonly accountEmail: string | null
  readonly accountDisplayName: string | null
  readonly lastError: string | null
  readonly isConfigured: boolean
  readonly isFeatureEnabled: boolean
}

export interface GoogleDriveFolderSummary {
  readonly id: string
  readonly name: string
}

export interface StoredOAuthTokens {
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAtMs: number
  readonly accountEmail: string | null
  readonly accountDisplayName: string | null
  readonly status: 'connected' | 'expired'
  readonly lastError: string | null
}

const StoredOAuthTokensSchema = z
  .object({
    accessToken: z.string(),
    refreshToken: z.string().nullable(),
    expiresAtMs: z.number().int().nonnegative(),
    accountEmail: z.string().nullable(),
    accountDisplayName: z.string().nullable(),
    status: z.enum(['connected', 'expired']),
    lastError: z.string().nullable()
  })
  .strict()

export interface GoogleDriveTokenStore {
  load(): StoredOAuthTokens | null
  save(tokens: StoredOAuthTokens): void
  clear(): void
}

export interface GoogleDriveSignInResult {
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresInSeconds: number
  readonly accountEmail: string | null
  readonly accountDisplayName: string | null
}

export interface GoogleDriveAuthServiceOptions {
  readonly tokenStore?: GoogleDriveTokenStore
  readonly tokenFilePath?: string
  readonly safeStorage?: {
    isEncryptionAvailable(): boolean
    encryptString(plainText: string): Buffer
    decryptString(encrypted: Buffer): string
  }
  readonly clientId?: string
  readonly clientSecret?: string
  readonly fetchFn?: typeof fetch
  readonly apiBaseUrl?: string
  readonly signInFlow?: () => Promise<GoogleDriveSignInResult>
  readonly refreshFlow?: (refreshToken: string) => Promise<{
    readonly accessToken: string
    readonly expiresInSeconds: number
    readonly refreshToken?: string | null
  }>
  readonly nowMs?: () => number
}

function createSafeStorageTokenStore(
  filePath: string,
  safeStorageApi?: GoogleDriveAuthServiceOptions['safeStorage']
): GoogleDriveTokenStore {
  return {
    load(): StoredOAuthTokens | null {
      if (!existsSync(filePath)) return null
      try {
        const raw = readFileSync(filePath)
        let jsonText: string
        if (safeStorageApi?.isEncryptionAvailable()) {
          jsonText = safeStorageApi.decryptString(raw)
        } else {
          return null
        }
        return StoredOAuthTokensSchema.parse(JSON.parse(jsonText))
      } catch {
        return null
      }
    },
    save(tokens: StoredOAuthTokens): void {
      if (!safeStorageApi?.isEncryptionAvailable()) {
        throw new BackupSnapshotError(
          'destination_access_denied',
          'OS credential encryption (safeStorage) is unavailable for storing Google Drive tokens'
        )
      }
      mkdirSync(dirname(filePath), { recursive: true })
      const encrypted = safeStorageApi.encryptString(JSON.stringify(tokens))
      writeFileSync(filePath, encrypted)
    },
    clear(): void {
      try {
        if (existsSync(filePath)) rmSync(filePath, { force: true })
      } catch {
        // ignore best-effort clear
      }
    }
  }
}

function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export class GoogleDriveAuthService {
  private readonly tokenStore: GoogleDriveTokenStore
  private readonly clientId?: string
  private readonly clientSecret?: string
  private readonly fetchFn: typeof fetch
  private readonly apiBaseUrl: string
  private readonly signInFlow?: GoogleDriveAuthServiceOptions['signInFlow']
  private readonly refreshFlow?: GoogleDriveAuthServiceOptions['refreshFlow']
  private readonly nowMs: () => number

  private cachedTokens: StoredOAuthTokens | null = null
  private authGeneration = 0
  private inflightRefresh: { generation: number; promise: Promise<string> } | null = null

  public constructor(options: GoogleDriveAuthServiceOptions = {}) {
    if (options.tokenStore) {
      this.tokenStore = options.tokenStore
    } else if (options.tokenFilePath) {
      this.tokenStore = createSafeStorageTokenStore(options.tokenFilePath, options.safeStorage)
    } else {
      let mem: StoredOAuthTokens | null = null
      this.tokenStore = {
        load: () => mem,
        save: (t) => {
          mem = t
        },
        clear: () => {
          mem = null
        }
      }
    }
    this.clientId = resolveConfiguredGoogleClientId(options.clientId)
    this.clientSecret = resolveConfiguredGoogleClientSecret(options.clientSecret)
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis)
    this.apiBaseUrl = (options.apiBaseUrl ?? GOOGLE_DRIVE_API_BASE_URL).replace(/\/+$/, '')
    this.signInFlow = options.signInFlow
    this.refreshFlow = options.refreshFlow
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.cachedTokens = this.tokenStore.load()
  }

  public isOAuthConfigured(): boolean {
    return Boolean(this.clientId || this.signInFlow)
  }

  public isFeatureEnabled(): boolean {
    return this.isOAuthConfigured() && process.env.PV_ENABLE_GOOGLE_DRIVE_BACKUP !== '0'
  }

  public getStatus(): GoogleDriveAccountStatus {
    const tokens = this.cachedTokens ?? this.tokenStore.load()
    this.cachedTokens = tokens
    const isConfigured = this.isOAuthConfigured()
    const isFeatureEnabled = this.isFeatureEnabled()
    if (!tokens) {
      return {
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured,
        isFeatureEnabled
      }
    }
    return {
      status: tokens.status,
      accountEmail: tokens.accountEmail,
      accountDisplayName: tokens.accountDisplayName,
      lastError: tokens.lastError,
      isConfigured,
      isFeatureEnabled
    }
  }

  public async connect(): Promise<GoogleDriveAccountStatus> {
    const startGeneration = ++this.authGeneration
    const res = this.signInFlow ? await this.signInFlow() : await this.runPkceLoopbackSignIn()
    if (this.authGeneration !== startGeneration) {
      return this.getStatus()
    }
    const tokens: StoredOAuthTokens = {
      accessToken: res.accessToken,
      refreshToken: res.refreshToken,
      expiresAtMs: this.nowMs() + Math.max(60, res.expiresInSeconds) * 1000,
      accountEmail: res.accountEmail,
      accountDisplayName: res.accountDisplayName,
      status: 'connected',
      lastError: null
    }
    this.tokenStore.save(tokens)
    this.cachedTokens = tokens
    return this.getStatus()
  }

  public disconnect(): GoogleDriveAccountStatus {
    this.authGeneration += 1
    this.cachedTokens = null
    this.tokenStore.clear()
    return this.getStatus()
  }

  public markAuthorizationExpired(
    reason = 'Google Drive authorization expired; reconnect required'
  ): void {
    const current = this.cachedTokens ?? this.tokenStore.load()
    if (!current) return
    this.authGeneration += 1
    const updated: StoredOAuthTokens = {
      ...current,
      accessToken: '',
      expiresAtMs: 0,
      status: 'expired',
      lastError: reason
    }
    this.cachedTokens = updated
    this.tokenStore.save(updated)
  }

  public async getAccessToken(options?: { readonly forceRefresh?: boolean }): Promise<string> {
    const current = this.cachedTokens ?? this.tokenStore.load()
    this.cachedTokens = current
    if (!current) {
      throw new BackupSnapshotError(
        'destination_access_denied',
        'Google Drive account is not connected'
      )
    }
    if (current.status === 'expired') {
      throw new BackupSnapshotError(
        'destination_access_denied',
        current.lastError ?? 'Google Drive authorization expired; please reconnect your account'
      )
    }

    const now = this.nowMs()
    if (!options?.forceRefresh && current.accessToken && current.expiresAtMs - now > 60_000) {
      return current.accessToken
    }

    if (!current.refreshToken) {
      this.markAuthorizationExpired('Google Drive session expired; please reconnect your account')
      throw new BackupSnapshotError(
        'destination_access_denied',
        'Google Drive session expired; please reconnect your account'
      )
    }

    const refreshGeneration = this.authGeneration
    if (this.inflightRefresh && this.inflightRefresh.generation === refreshGeneration) {
      return this.inflightRefresh.promise
    }

    let refreshPromise: Promise<string> | null = null
    refreshPromise = (async () => {
      try {
        const refreshed = this.refreshFlow
          ? await this.refreshFlow(current.refreshToken!)
          : await this.runTokenRefresh(current.refreshToken!)
        if (this.authGeneration !== refreshGeneration) {
          throw new BackupSnapshotError(
            'destination_access_denied',
            'Google Drive authorization was disconnected or superseded during token refresh'
          )
        }
        const nextTokens: StoredOAuthTokens = {
          ...current,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? current.refreshToken,
          expiresAtMs: this.nowMs() + Math.max(60, refreshed.expiresInSeconds) * 1000,
          status: 'connected',
          lastError: null
        }
        this.tokenStore.save(nextTokens)
        this.cachedTokens = nextTokens
        return nextTokens.accessToken
      } catch (err) {
        if (this.authGeneration !== refreshGeneration) {
          if (err instanceof BackupSnapshotError && err.code === 'destination_access_denied') {
            throw err
          }
          throw new BackupSnapshotError(
            'destination_access_denied',
            'Google Drive authorization was disconnected or superseded during token refresh'
          )
        }
        const msg = err instanceof Error ? err.message : String(err)
        this.markAuthorizationExpired(`Google Drive authorization expired: ${msg}`)
        throw new BackupSnapshotError(
          'destination_access_denied',
          `Google Drive authorization expired; please reconnect your account (${msg})`
        )
      } finally {
        if (refreshPromise !== null && this.inflightRefresh?.promise === refreshPromise) {
          this.inflightRefresh = null
        }
      }
    })()

    this.inflightRefresh = { generation: refreshGeneration, promise: refreshPromise }
    return refreshPromise
  }

  public async listFolders(parentId = 'root'): Promise<GoogleDriveFolderSummary[]> {
    const token = await this.getAccessToken()
    const q = `'${escapeDriveQuery(parentId)}' in parents and mimeType = '${DRIVE_FOLDER_MIME_TYPE}' and trashed = false`
    const folders: GoogleDriveFolderSummary[] = []
    let pageToken: string | undefined

    for (let page = 0; page < 10; page++) {
      const params = new URLSearchParams({
        q,
        fields: 'nextPageToken,files(id,name)',
        spaces: 'drive',
        orderBy: 'name',
        pageSize: '200'
      })
      if (pageToken) {
        params.set('pageToken', pageToken)
      }
      const res = await this.fetchWithAuthRetry(
        `${this.apiBaseUrl}/files?${params.toString()}`,
        { method: 'GET' },
        token
      )
      if (!res.ok) {
        await this.throwDriveHttpError(res, 'list Google Drive folders', 'destination_unavailable')
      }
      const data = (await res.json()) as {
        nextPageToken?: string
        files?: Array<{ id: string; name: string }>
      }
      for (const f of data.files ?? []) {
        folders.push({ id: f.id, name: f.name })
      }
      if (!data.nextPageToken) {
        break
      }
      pageToken = data.nextPageToken
    }

    return folders
  }

  public async createFolder(name: string, parentId = 'root'): Promise<GoogleDriveFolderSummary> {
    const trimmed = name.trim()
    if (!trimmed) {
      throw new Error('Folder name must not be empty')
    }
    const token = await this.getAccessToken()
    const res = await this.fetchWithAuthRetry(
      `${this.apiBaseUrl}/files`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
          name: trimmed,
          mimeType: DRIVE_FOLDER_MIME_TYPE,
          parents: [parentId]
        })
      },
      token
    )
    if (!res.ok) {
      await this.throwDriveHttpError(
        res,
        `create Google Drive folder "${trimmed}"`,
        'destination_write_failed'
      )
    }
    const created = (await res.json()) as { id: string; name: string }
    return { id: created.id, name: created.name }
  }

  public async verifyFolderWritable(folderId: string): Promise<{
    readonly id: string
    readonly name: string
    readonly writable: boolean
  }> {
    const token = await this.getAccessToken()
    const params = new URLSearchParams({
      fields: 'id,name,trashed,capabilities(canAddChildren)'
    })
    const res = await this.fetchWithAuthRetry(
      `${this.apiBaseUrl}/files/${encodeURIComponent(folderId)}?${params.toString()}`,
      { method: 'GET' },
      token
    )
    if (!res.ok) {
      await this.throwDriveHttpError(res, 'verify Google Drive folder', 'destination_unavailable')
    }
    const data = (await res.json()) as {
      id?: string
      name?: string
      trashed?: boolean
      capabilities?: { canAddChildren?: boolean }
    }
    if (data.trashed || data.capabilities?.canAddChildren === false) {
      throw new BackupSnapshotError(
        'destination_access_denied',
        'Personal Vault cannot save to that Google Drive folder because it is read-only or in the trash.'
      )
    }
    return {
      id: data.id ?? folderId,
      name: data.name ?? 'Personal Vault Backup',
      writable: true
    }
  }

  public async findOrCreateDefaultBackupFolder(
    folderName = 'Personal Vault Backup'
  ): Promise<{ readonly folder: GoogleDriveFolderSummary; readonly reusedExisting: boolean }> {
    const normalizedTarget = folderName.trim().toLowerCase()
    const existingFolders = await this.listFolders('root')
    const existing = existingFolders.find((f) => f.name.trim().toLowerCase() === normalizedTarget)
    if (existing) {
      return { folder: existing, reusedExisting: true }
    }
    const created = await this.createFolder(folderName, 'root')
    return { folder: created, reusedExisting: false }
  }

  private async throwDriveHttpError(
    res: Response,
    action: string,
    fallbackCode: 'destination_unavailable' | 'destination_write_failed'
  ): Promise<never> {
    const bodyText = await res.text()
    if (isDriveQuotaExceededBody(bodyText)) {
      throw new BackupSnapshotError(
        'destination_disk_full',
        `Google Drive storage is full while trying to ${action}.`
      )
    }
    if (isDriveRateLimitBody(res.status, bodyText)) {
      const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('Retry-After'))
      const retrySuffix = retryAfterSeconds !== null ? ` (retry after ${retryAfterSeconds}s)` : ''
      throw new BackupSnapshotError(
        'destination_rate_limited',
        `Google Drive is temporarily limiting requests during ${action}${retrySuffix}`,
        retryAfterSeconds
      )
    }
    if (res.status === 403) {
      const reason = classifyDriveForbiddenReason(bodyText)
      if (reason === 'insufficient_scope') {
        this.markAuthorizationExpired(
          'Google Drive permission is missing. Reconnect Google Drive and check the box allowing Personal Vault to manage its own backup files.'
        )
        throw new BackupSnapshotError(
          'destination_access_denied',
          'Google Drive permission was not granted during sign-in. Click Reconnect Google Drive and check the box allowing Personal Vault to manage its own backup files in Google Drive.'
        )
      }
      if (reason === 'api_disabled') {
        throw new BackupSnapshotError(
          'destination_access_denied',
          'The Google Drive API is not enabled for this Google Cloud OAuth project. Enable the Google Drive API in Google Cloud Console and try again.'
        )
      }
    }
    if (res.status === 401 || res.status === 403) {
      throw new BackupSnapshotError(
        'destination_access_denied',
        action === 'verify Google Drive folder'
          ? 'Personal Vault cannot save to that Google Drive folder. Check permissions or reconnect Google Drive.'
          : `Failed to ${action} (${res.status})`
      )
    }
    throw new BackupSnapshotError(fallbackCode, `Failed to ${action} (${res.status})`)
  }

  private async fetchWithAuthRetry(
    url: string,
    init: RequestInit,
    initialToken: string
  ): Promise<Response> {
    const send = async (tok: string): Promise<Response> =>
      this.fetchFn(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${tok}`
        }
      })

    let res = await send(initialToken)
    if (res.status === 401) {
      // Force refresh attempt if refresh token is available; if refresh fails, marks expired
      const current = this.cachedTokens ?? this.tokenStore.load()
      if (current?.refreshToken) {
        this.cachedTokens = { ...current, expiresAtMs: 0 }
        const freshToken = await this.getAccessToken()
        res = await send(freshToken)
      }
      if (res.status === 401) {
        this.markAuthorizationExpired('Google Drive returned 401 Unauthorized; reconnect required')
      }
    }
    return res
  }

  private async runTokenRefresh(refreshToken: string): Promise<{
    readonly accessToken: string
    readonly expiresInSeconds: number
    readonly refreshToken?: string | null
  }> {
    if (!this.clientId) {
      throw new Error('Google Drive sign-in is not configured in this build.')
    }
    const body = new URLSearchParams({
      client_id: this.clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken
    })
    if (this.clientSecret) {
      body.set('client_secret', this.clientSecret)
    }
    const res = await this.fetchFn(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
    if (!res.ok) {
      throw new Error(`Token refresh failed (${res.status})`)
    }
    const data = (await res.json()) as {
      access_token: string
      expires_in?: number
      refresh_token?: string
    }
    return {
      accessToken: data.access_token,
      expiresInSeconds: data.expires_in ?? 3600,
      refreshToken: data.refresh_token ?? null
    }
  }

  private async runPkceLoopbackSignIn(): Promise<GoogleDriveSignInResult> {
    if (!this.clientId) {
      throw new BackupSnapshotError(
        'destination_access_denied',
        'Google Drive sign-in is not configured in this build.'
      )
    }

    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const state = randomBytes(16).toString('hex')

    const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>(
      (resolve, reject) => {
        const server = createServer((req, res) => {
          try {
            const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
            if (reqUrl.pathname !== '/oauth2callback') {
              res.writeHead(404).end('Not found')
              return
            }
            const errParam = reqUrl.searchParams.get('error')
            if (errParam) {
              res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Authorization denied.')
              server.close()
              reject(
                new BackupSnapshotError('destination_access_denied', `OAuth error: ${errParam}`)
              )
              return
            }
            const returnedState = reqUrl.searchParams.get('state')
            const authCode = reqUrl.searchParams.get('code')
            if (returnedState !== state || !authCode) {
              res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OAuth state.')
              server.close()
              reject(
                new BackupSnapshotError('destination_access_denied', 'Invalid OAuth callback state')
              )
              return
            }
            res
              .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
              .end(
                '<!doctype html><html><body><h2>Personal Vault</h2><p>Google Drive connected. You may close this tab.</p></body></html>'
              )
            const addr = server.address()
            const port = typeof addr === 'object' && addr ? addr.port : 0
            server.close()
            resolve({ code: authCode, redirectUri: `http://127.0.0.1:${port}/oauth2callback` })
          } catch (err) {
            server.close()
            reject(err)
          }
        })

        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          const port = typeof addr === 'object' && addr ? addr.port : 0
          const redirect = `http://127.0.0.1:${port}/oauth2callback`
          const authParams = new URLSearchParams({
            client_id: this.clientId!,
            redirect_uri: redirect,
            response_type: 'code',
            scope: `${GOOGLE_DRIVE_FILE_SCOPE} openid email profile`,
            access_type: 'offline',
            prompt: 'consent',
            state,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256'
          })
          void shell.openExternal(`${GOOGLE_OAUTH_AUTH_URL}?${authParams.toString()}`)
        })

        server.on('error', reject)
      }
    )

    const tokenBody = new URLSearchParams({
      client_id: this.clientId,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    })
    if (this.clientSecret) {
      tokenBody.set('client_secret', this.clientSecret)
    }

    const tokenRes = await this.fetchFn(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString()
    })
    if (!tokenRes.ok) {
      throw new BackupSnapshotError(
        'destination_access_denied',
        `OAuth token exchange failed (${tokenRes.status})`
      )
    }
    const tokenJson = (await tokenRes.json()) as {
      access_token: string
      refresh_token?: string
      expires_in?: number
      scope?: string
    }

    if (typeof tokenJson.scope === 'string' && !hasRequiredDriveFileScope(tokenJson.scope)) {
      throw new BackupSnapshotError(
        'destination_access_denied',
        'Google Drive permission was not granted during sign-in. Click Connect Google Drive again and check the box allowing Personal Vault to manage its own backup files in Google Drive.'
      )
    }

    let accountEmail: string | null = null
    let accountDisplayName: string | null = null
    try {
      const userRes = await this.fetchFn(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` }
      })
      if (userRes.ok) {
        const userJson = (await userRes.json()) as { email?: string; name?: string }
        accountEmail = userJson.email ?? null
        accountDisplayName = userJson.name ?? null
      }
    } catch {
      // userinfo is optional
    }

    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token ?? null,
      expiresInSeconds: tokenJson.expires_in ?? 3600,
      accountEmail,
      accountDisplayName
    }
  }
}

export function createDriveBackupFolderParentDirHint(
  backupDirName = 'Personal Vault Backup'
): string {
  return backupDirName
}
