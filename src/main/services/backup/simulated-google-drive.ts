/**
 * Personal Vault — Simulated Google Drive (TEST MODE ONLY)
 *
 * Local, sandbox-contained Google Drive REST v3 simulator for exercising the
 * guided Google Drive backup, verification, reconnect, and restore UI in
 * TEST MODE with ZERO network calls and ZERO access to real Google accounts.
 *
 * Never instantiate or expose this service outside TEST MODE.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import type { GoogleDriveAccountStatus, GoogleDriveFolderSummary } from './google-drive-auth'
import type { EnabledTestModeConfig } from '../../test-mode'

export const SIMULATED_DRIVE_FOLDER_PREFIX = 'pv-sim-drive-'
export const SIMULATED_DRIVE_API_BASE_URL = 'https://simulated-drive.local/drive/v3'
export const SIMULATED_DRIVE_UPLOAD_BASE_URL = 'https://simulated-drive.local/upload/drive/v3'
const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'

export function isSimulatedGoogleDriveFolderId(folderId: string | null | undefined): boolean {
  return typeof folderId === 'string' && folderId.startsWith(SIMULATED_DRIVE_FOLDER_PREFIX)
}

interface SimDriveEntry {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly parents: readonly string[]
  readonly size: number
  readonly trashed: boolean
  readonly createdAtMs: number
}

interface SimDriveState {
  connected: boolean
  expired: boolean
  accountEmail: string | null
  accountDisplayName: string | null
  entries: Record<string, SimDriveEntry>
}

interface SimResumableSession {
  readonly id: string
  readonly fileId: string
  readonly name: string
  readonly mimeType: string
  readonly parentId: string | null
  readonly isUpdate: boolean
  readonly totalLength: number
  chunks: Buffer[]
  receivedBytes: number
}

function unescapeDriveQueryString(value: string): string {
  return value.replace(/\\'/g, "'").replace(/\\\\/g, '\\')
}

function parseMultipartRelated(
  bodyBytes: Uint8Array,
  contentType: string
): { metadata: Record<string, unknown>; data: Buffer } {
  const boundaryMatch = /boundary=([^\s;]+)/i.exec(contentType)
  if (!boundaryMatch?.[1]) {
    throw new Error('Simulated Drive: missing multipart boundary')
  }
  const boundary = boundaryMatch[1].replace(/^"|"$/g, '')
  const bodyBuf = Buffer.from(bodyBytes)
  const sepBuf = Buffer.from(`--${boundary}`, 'utf8')
  const parts: Buffer[] = []
  let pos = 0
  while (pos < bodyBuf.length) {
    const start = bodyBuf.indexOf(sepBuf, pos)
    if (start === -1) break
    const afterSep = start + sepBuf.length
    if (bodyBuf.subarray(afterSep, afterSep + 2).toString('utf8') === '--') {
      break
    }
    const contentStart =
      bodyBuf.subarray(afterSep, afterSep + 2).toString('utf8') === '\r\n' ? afterSep + 2 : afterSep
    const next = bodyBuf.indexOf(sepBuf, contentStart)
    if (next === -1) break
    let contentEnd = next
    if (bodyBuf.subarray(contentEnd - 2, contentEnd).toString('utf8') === '\r\n') {
      contentEnd -= 2
    }
    parts.push(bodyBuf.subarray(contentStart, contentEnd))
    pos = next
  }

  if (parts.length < 2) {
    throw new Error('Simulated Drive: expected metadata and media multipart parts')
  }
  const splitHeaderBody = (part: Buffer): Buffer => {
    const marker = Buffer.from('\r\n\r\n', 'utf8')
    const idx = part.indexOf(marker)
    return idx === -1 ? part : part.subarray(idx + 4)
  }
  const metaText = splitHeaderBody(parts[0]!).toString('utf8')
  const data = Buffer.from(splitHeaderBody(parts[1]!))
  const metadata = JSON.parse(metaText) as Record<string, unknown>
  return { metadata, data }
}

interface ParsedDriveQuery {
  readonly trashedFalse: boolean
  readonly name: string | null
  readonly parent: string | null
  readonly mimeType: string | null
}

function parseDriveQuery(q: string | null): ParsedDriveQuery {
  if (!q || !q.trim()) {
    return { trashedFalse: false, name: null, parent: null, mimeType: null }
  }
  const trimmed = q.trim()
  const nameMatch = /name\s*=\s*'((?:\\'|\\\\|[^'])*)'/i.exec(trimmed)
  const parentMatch = /'((?:\\'|\\\\|[^'])*)'\s+in\s+parents/i.exec(trimmed)
  const mimeMatch = /mimeType\s*=\s*'((?:\\'|\\\\|[^'])*)'/i.exec(trimmed)
  return {
    trashedFalse: /trashed\s*=\s*false/i.test(trimmed),
    name: nameMatch?.[1] !== undefined ? unescapeDriveQueryString(nameMatch[1]) : null,
    parent: parentMatch?.[1] !== undefined ? unescapeDriveQueryString(parentMatch[1]) : null,
    mimeType: mimeMatch?.[1] !== undefined ? unescapeDriveQueryString(mimeMatch[1]) : null
  }
}

function matchesParsedDriveQuery(entry: SimDriveEntry, parsed: ParsedDriveQuery): boolean {
  if (parsed.trashedFalse && entry.trashed) return false
  if (parsed.name !== null && entry.name !== parsed.name) return false
  if (parsed.parent !== null && !entry.parents.includes(parsed.parent)) return false
  if (parsed.mimeType !== null && entry.mimeType !== parsed.mimeType) return false
  return true
}

function parentNameIndexKey(parentId: string, name: string): string {
  return `${parentId}\0${name}`
}

function jsonResponse(payload: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers
    }
  })
}

export class SimulatedGoogleDriveService {
  public readonly storageDir: string
  private readonly statePath: string
  private readonly blobsDir: string
  private readonly testModeConfig: EnabledTestModeConfig
  private readonly sessions = new Map<string, SimResumableSession>()
  private readonly accessToken = `pv-sim-token-${randomBytes(12).toString('hex')}`
  private state: SimDriveState
  private readonly childrenByParent = new Map<string, Set<string>>()
  private readonly byParentAndName = new Map<string, Set<string>>()
  private stateDirty = false
  private flushTimer: ReturnType<typeof setImmediate> | null = null

  public constructor(options: {
    readonly testModeConfig: EnabledTestModeConfig
    readonly storageDir?: string
  }) {
    if (!options.testModeConfig.enabled) {
      throw new Error('Simulated Google Drive is only permitted inside TEST MODE.')
    }
    this.testModeConfig = options.testModeConfig
    const targetDir =
      options.storageDir ?? join(options.testModeConfig.rootDir, 'simulated-google-drive')
    const verifiedDir = options.testModeConfig.assertPathAllowed(
      targetDir,
      'simulated Google Drive sandbox'
    )
    this.storageDir = verifiedDir
    this.statePath = join(verifiedDir, 'drive-index.json')
    this.blobsDir = join(verifiedDir, 'blobs')
    mkdirSync(this.blobsDir, { recursive: true })
    this.state = this.loadState()
    this.rebuildIndexes()
  }

  private rebuildIndexes(): void {
    this.childrenByParent.clear()
    this.byParentAndName.clear()
    for (const entry of Object.values(this.state.entries)) {
      this.indexEntry(entry)
    }
  }

  private indexEntry(entry: SimDriveEntry): void {
    for (const parentId of entry.parents) {
      let children = this.childrenByParent.get(parentId)
      if (!children) {
        children = new Set<string>()
        this.childrenByParent.set(parentId, children)
      }
      children.add(entry.id)

      const key = parentNameIndexKey(parentId, entry.name)
      let byName = this.byParentAndName.get(key)
      if (!byName) {
        byName = new Set<string>()
        this.byParentAndName.set(key, byName)
      }
      byName.add(entry.id)
    }
  }

  private unindexEntry(entry: SimDriveEntry): void {
    for (const parentId of entry.parents) {
      const children = this.childrenByParent.get(parentId)
      if (children) {
        children.delete(entry.id)
        if (children.size === 0) this.childrenByParent.delete(parentId)
      }
      const key = parentNameIndexKey(parentId, entry.name)
      const byName = this.byParentAndName.get(key)
      if (byName) {
        byName.delete(entry.id)
        if (byName.size === 0) this.byParentAndName.delete(key)
      }
    }
  }

  private putEntry(entry: SimDriveEntry): void {
    const existing = this.state.entries[entry.id]
    if (existing) {
      this.unindexEntry(existing)
    }
    this.state.entries[entry.id] = entry
    this.indexEntry(entry)
  }

  private removeEntry(entryId: string): void {
    const existing = this.state.entries[entryId]
    if (existing) {
      this.unindexEntry(existing)
      delete this.state.entries[entryId]
    }
  }

  private queryEntries(q: string | null): SimDriveEntry[] {
    const parsed = parseDriveQuery(q)
    let candidateIds: Iterable<string>
    if (parsed.parent !== null && parsed.name !== null) {
      candidateIds = this.byParentAndName.get(parentNameIndexKey(parsed.parent, parsed.name)) ?? []
    } else if (parsed.parent !== null) {
      candidateIds = this.childrenByParent.get(parsed.parent) ?? []
    } else {
      candidateIds = Object.keys(this.state.entries)
    }
    const results: SimDriveEntry[] = []
    for (const id of candidateIds) {
      const entry = this.state.entries[id]
      if (entry && matchesParsedDriveQuery(entry, parsed)) {
        results.push(entry)
      }
    }
    return results
  }

  private loadState(): SimDriveState {
    if (existsSync(this.statePath)) {
      try {
        const raw = readFileSync(this.statePath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<SimDriveState>
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.entries &&
          typeof parsed.entries === 'object'
        ) {
          return {
            connected: Boolean(parsed.connected),
            expired: Boolean(parsed.expired),
            accountEmail: typeof parsed.accountEmail === 'string' ? parsed.accountEmail : null,
            accountDisplayName:
              typeof parsed.accountDisplayName === 'string' ? parsed.accountDisplayName : null,
            entries: parsed.entries
          }
        }
      } catch {
        // Fall through to clean initial state
      }
    }
    return {
      connected: false,
      expired: false,
      accountEmail: null,
      accountDisplayName: null,
      entries: {}
    }
  }

  private saveState(): void {
    if (this.flushTimer !== null) {
      clearImmediate(this.flushTimer)
      this.flushTimer = null
    }
    this.testModeConfig.assertPathAllowed(this.statePath, 'simulated Google Drive index')
    mkdirSync(this.storageDir, { recursive: true })
    const serialized = JSON.stringify(this.state)
    const tempPath = join(this.storageDir, `drive-index.${process.pid}.${randomUUID()}.tmp`)
    this.testModeConfig.assertPathAllowed(tempPath, 'simulated Google Drive index temp')
    let fd: number | null = null
    try {
      fd = openSync(tempPath, 'wx')
      const bytes = Buffer.from(serialized, 'utf8')
      let offset = 0
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset)
        if (written <= 0) {
          throw new Error('Zero bytes written to simulated Google Drive index temp file')
        }
        offset += written
      }
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      try {
        renameSync(tempPath, this.statePath)
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException | null)?.code
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'EEXIST') {
          writeFileSync(this.statePath, bytes)
          rmSync(tempPath, { force: true })
        } else {
          throw renameErr
        }
      }
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore close error
        }
      }
      try {
        if (existsSync(tempPath)) rmSync(tempPath, { force: true })
      } catch {
        // ignore temp cleanup error
      }
      throw err
    }
    this.stateDirty = false
  }

  private markStateDirty(): void {
    this.stateDirty = true
    if (this.flushTimer === null) {
      this.flushTimer = setImmediate(() => {
        this.flushTimer = null
        if (this.stateDirty) {
          this.saveState()
        }
      })
    }
  }

  public flushState(): void {
    if (this.stateDirty || this.flushTimer !== null) {
      this.saveState()
    }
  }

  private blobPath(fileId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) {
      throw new Error(`Invalid simulated Drive file id: ${fileId}`)
    }
    const candidate = join(this.blobsDir, fileId)
    return this.testModeConfig.assertPathAllowed(candidate, 'simulated Google Drive file')
  }

  private generateId(): string {
    return `${SIMULATED_DRIVE_FOLDER_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 20)}`
  }

  public getStatus(): GoogleDriveAccountStatus & {
    readonly isSimulated: true
    readonly realDriveBlockedReason: string
  } {
    const status: GoogleDriveAccountStatus['status'] = this.state.connected
      ? this.state.expired
        ? 'expired'
        : 'connected'
      : 'disconnected'
    return {
      status,
      accountEmail: this.state.connected ? this.state.accountEmail : null,
      accountDisplayName: this.state.connected ? this.state.accountDisplayName : null,
      lastError: this.state.expired
        ? 'Simulated sign-in expired. Click Reconnect to continue testing.'
        : null,
      isConfigured: true,
      isFeatureEnabled: true,
      isSimulated: true,
      realDriveBlockedReason:
        'Real Google Drive accounts are disabled in TEST MODE so your personal cloud storage is never touched.'
    }
  }

  public async connect(): Promise<
    GoogleDriveAccountStatus & {
      readonly isSimulated: true
      readonly realDriveBlockedReason: string
    }
  > {
    this.state.connected = true
    this.state.expired = false
    this.state.accountEmail = 'test-sandbox@simulated.local'
    this.state.accountDisplayName = 'Simulated Google Drive (TEST MODE)'
    this.saveState()
    return this.getStatus()
  }

  public disconnect(): GoogleDriveAccountStatus & {
    readonly isSimulated: true
    readonly realDriveBlockedReason: string
  } {
    this.state.connected = false
    this.state.expired = false
    this.saveState()
    return this.getStatus()
  }

  public simulateTokenExpiry(): void {
    if (this.state.connected) {
      this.state.expired = true
      this.saveState()
    }
  }

  public async getAccessToken(): Promise<string> {
    if (!this.state.connected) {
      throw new Error('Simulated Google Drive is not connected.')
    }
    if (this.state.expired) {
      throw new Error('Simulated Google Drive authorization expired.')
    }
    return this.accessToken
  }

  public async listFolders(parentId?: string): Promise<readonly GoogleDriveFolderSummary[]> {
    await this.getAccessToken()
    const targetParent = parentId ?? 'root'
    const ids = this.childrenByParent.get(targetParent)
    if (!ids) return []
    const folders: GoogleDriveFolderSummary[] = []
    for (const id of ids) {
      const e = this.state.entries[id]
      if (e && !e.trashed && e.mimeType === DRIVE_FOLDER_MIME_TYPE) {
        folders.push({ id: e.id, name: e.name })
      }
    }
    return folders.sort((a, b) => a.name.localeCompare(b.name))
  }

  public async createFolder(name: string, parentId?: string): Promise<GoogleDriveFolderSummary> {
    await this.getAccessToken()
    const trimmed = name.trim()
    if (!trimmed) {
      throw new Error('Folder name cannot be empty.')
    }
    const targetParent = parentId ?? 'root'
    const existingIds = this.byParentAndName.get(parentNameIndexKey(targetParent, trimmed))
    if (existingIds) {
      for (const id of existingIds) {
        const existing = this.state.entries[id]
        if (existing && !existing.trashed && existing.mimeType === DRIVE_FOLDER_MIME_TYPE) {
          return { id: existing.id, name: existing.name }
        }
      }
    }
    const id = this.generateId()
    const entry: SimDriveEntry = {
      id,
      name: trimmed,
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [targetParent],
      size: 0,
      trashed: false,
      createdAtMs: Date.now()
    }
    this.putEntry(entry)
    this.saveState()
    return { id: entry.id, name: entry.name }
  }

  public async findOrCreateDefaultBackupFolder(
    defaultName = 'Personal Vault Backup'
  ): Promise<{ readonly folder: GoogleDriveFolderSummary; readonly reusedExisting: boolean }> {
    await this.getAccessToken()
    const folders = await this.listFolders('root')
    const existing = folders.find((f) => f.name.toLowerCase() === defaultName.trim().toLowerCase())
    if (existing) {
      return { folder: existing, reusedExisting: true }
    }
    const created = await this.createFolder(defaultName, 'root')
    return { folder: created, reusedExisting: false }
  }

  public async verifyFolderWritable(folderId: string): Promise<{ readonly name: string | null }> {
    await this.getAccessToken()
    const entry = this.state.entries[folderId]
    if (!entry || entry.trashed || entry.mimeType !== DRIVE_FOLDER_MIME_TYPE) {
      throw new Error('Simulated Google Drive folder could not be found.')
    }
    return { name: entry.name }
  }

  private assertAuthorized(init?: RequestInit): Response | null {
    if (!this.state.connected || this.state.expired) {
      return jsonResponse(
        { error: { code: 401, message: 'Simulated Google Drive authorization required' } },
        401
      )
    }
    const headers = new Headers(init?.headers)
    const auth = headers.get('authorization')
    if (auth !== `Bearer ${this.accessToken}`) {
      return jsonResponse(
        { error: { code: 401, message: 'Invalid simulated authorization token' } },
        401
      )
    }
    return null
  }

  public createFetch(): typeof fetch {
    const simFetch = async (
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(rawUrl)
      if (url.hostname !== 'simulated-drive.local') {
        throw new Error(`Simulated Google Drive blocked unexpected network host: ${url.hostname}`)
      }
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)

      // Resumable upload chunk / status PUTs do not carry Authorization header
      if (url.pathname.startsWith('/upload/drive/v3/sessions/')) {
        const sessionId = url.pathname.slice('/upload/drive/v3/sessions/'.length)
        const session = this.sessions.get(sessionId)
        if (!session) {
          return jsonResponse({ error: { code: 404, message: 'Upload session not found' } }, 404)
        }
        const contentRange = headers.get('content-range') ?? ''
        const statusQueryMatch = /^bytes\s+\*\/(\d+)$/i.exec(contentRange.trim())
        if (statusQueryMatch) {
          if (session.receivedBytes >= session.totalLength && session.totalLength > 0) {
            const entry = this.state.entries[session.fileId]
            if (entry) {
              return jsonResponse({
                id: entry.id,
                name: entry.name,
                mimeType: entry.mimeType,
                size: String(entry.size)
              })
            }
          }
          const rangeHeaders: Record<string, string> =
            session.receivedBytes > 0 ? { Range: `bytes=0-${session.receivedBytes - 1}` } : {}
          return new Response(null, { status: 308, headers: rangeHeaders })
        }

        const rawBody =
          init?.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : init?.body instanceof ArrayBuffer
              ? Buffer.from(init.body)
              : typeof init?.body === 'string'
                ? Buffer.from(init.body, 'utf8')
                : Buffer.alloc(0)
        if (rawBody.length > 0) {
          session.chunks.push(rawBody)
          session.receivedBytes += rawBody.length
        }

        if (session.receivedBytes < session.totalLength) {
          return new Response(null, {
            status: 308,
            headers: { Range: `bytes=0-${Math.max(0, session.receivedBytes - 1)}` }
          })
        }

        const fullBuf = Buffer.concat(session.chunks)
        mkdirSync(this.blobsDir, { recursive: true })
        writeFileSync(this.blobPath(session.fileId), fullBuf)
        const existing = this.state.entries[session.fileId]
        const entry: SimDriveEntry = {
          id: session.fileId,
          name: session.name,
          mimeType: session.mimeType,
          parents: session.isUpdate && existing ? existing.parents : [session.parentId ?? 'root'],
          size: fullBuf.length,
          trashed: false,
          createdAtMs: existing?.createdAtMs ?? Date.now()
        }
        this.putEntry(entry)
        this.sessions.delete(sessionId)
        this.markStateDirty()
        return jsonResponse({
          id: entry.id,
          name: entry.name,
          mimeType: entry.mimeType,
          size: String(entry.size)
        })
      }

      const authErr = this.assertAuthorized(init)
      if (authErr) return authErr

      // GET /drive/v3/files/generateIds
      if (url.pathname === '/drive/v3/files/generateIds' && method === 'GET') {
        const count = Math.min(100, Math.max(1, Number(url.searchParams.get('count') ?? '10')))
        const ids = Array.from({ length: count }, () => this.generateId())
        return jsonResponse({ kind: 'drive#generatedIds', space: 'drive', ids })
      }

      // GET /drive/v3/files (list/search)
      if (url.pathname === '/drive/v3/files' && method === 'GET') {
        const q = url.searchParams.get('q')
        const files = this.queryEntries(q).map((e) => ({
          id: e.id,
          name: e.name,
          mimeType: e.mimeType,
          size: String(e.size)
        }))
        return jsonResponse({ files })
      }

      // POST /drive/v3/files (create folder / metadata)
      if (url.pathname === '/drive/v3/files' && method === 'POST') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          id?: string
          name?: string
          mimeType?: string
          parents?: string[]
        }
        const id =
          payload.id && /^[a-zA-Z0-9_-]+$/.test(payload.id) ? payload.id : this.generateId()
        if (this.state.entries[id]) {
          return jsonResponse({ error: { code: 409, message: 'File id already exists' } }, 409)
        }
        const entry: SimDriveEntry = {
          id,
          name: String(payload.name ?? 'untitled'),
          mimeType: String(payload.mimeType ?? DRIVE_FOLDER_MIME_TYPE),
          parents:
            Array.isArray(payload.parents) && payload.parents.length > 0
              ? payload.parents
              : ['root'],
          size: 0,
          trashed: false,
          createdAtMs: Date.now()
        }
        this.putEntry(entry)
        this.markStateDirty()
        return jsonResponse({ id: entry.id, name: entry.name, mimeType: entry.mimeType })
      }

      // Multipart or Resumable upload initiation
      const uploadMatch = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(url.pathname)
      if (uploadMatch && (method === 'POST' || method === 'PATCH')) {
        const existingFileId = uploadMatch[1] ? decodeURIComponent(uploadMatch[1]) : null
        const uploadType = url.searchParams.get('uploadType')
        if (uploadType === 'multipart') {
          const contentType = headers.get('content-type') ?? ''
          const bodyBytes =
            init?.body instanceof Uint8Array
              ? init.body
              : init?.body instanceof ArrayBuffer
                ? new Uint8Array(init.body)
                : Buffer.alloc(0)
          const { metadata, data } = parseMultipartRelated(bodyBytes, contentType)
          const requestedId =
            existingFileId ??
            (typeof metadata.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(metadata.id)
              ? metadata.id
              : this.generateId())
          if (!existingFileId && this.state.entries[requestedId]) {
            return jsonResponse({ error: { code: 409, message: 'File id already exists' } }, 409)
          }
          const existing = this.state.entries[requestedId]
          mkdirSync(this.blobsDir, { recursive: true })
          writeFileSync(this.blobPath(requestedId), data)
          const parents = Array.isArray(metadata.parents)
            ? metadata.parents.filter((p): p is string => typeof p === 'string')
            : (existing?.parents ?? ['root'])
          const entry: SimDriveEntry = {
            id: requestedId,
            name: typeof metadata.name === 'string' ? metadata.name : (existing?.name ?? 'unnamed'),
            mimeType:
              typeof metadata.mimeType === 'string'
                ? metadata.mimeType
                : (existing?.mimeType ?? 'application/octet-stream'),
            parents,
            size: data.length,
            trashed: false,
            createdAtMs: existing?.createdAtMs ?? Date.now()
          }
          this.putEntry(entry)
          this.markStateDirty()
          return jsonResponse({
            id: entry.id,
            name: entry.name,
            mimeType: entry.mimeType,
            size: String(entry.size)
          })
        }

        if (uploadType === 'resumable') {
          const metadata = JSON.parse(String(init?.body ?? '{}')) as {
            id?: string
            name?: string
            mimeType?: string
            parents?: string[]
          }
          const totalLength = Number(headers.get('x-upload-content-length') ?? '0')
          const fileId =
            existingFileId ??
            (metadata.id && /^[a-zA-Z0-9_-]+$/.test(metadata.id) ? metadata.id : this.generateId())
          const sessionId = randomUUID().replace(/-/g, '')
          const existing = this.state.entries[fileId]
          this.sessions.set(sessionId, {
            id: sessionId,
            fileId,
            name: metadata.name ?? existing?.name ?? 'unnamed',
            mimeType:
              metadata.mimeType ??
              headers.get('x-upload-content-type') ??
              existing?.mimeType ??
              'application/octet-stream',
            parentId:
              Array.isArray(metadata.parents) && metadata.parents[0]
                ? metadata.parents[0]
                : (existing?.parents[0] ?? 'root'),
            isUpdate: Boolean(existingFileId),
            totalLength: Number.isFinite(totalLength) && totalLength >= 0 ? totalLength : 0,
            chunks: [],
            receivedBytes: 0
          })
          return new Response(null, {
            status: 200,
            headers: {
              Location: `${SIMULATED_DRIVE_UPLOAD_BASE_URL}/sessions/${sessionId}`
            }
          })
        }
      }

      // GET / DELETE /drive/v3/files/:id
      const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
      if (fileMatch?.[1]) {
        const fileId = decodeURIComponent(fileMatch[1])
        const entry = this.state.entries[fileId]
        if (method === 'GET') {
          if (!entry || entry.trashed) {
            return jsonResponse({ error: { code: 404, message: 'File not found' } }, 404)
          }
          if (url.searchParams.get('alt') === 'media') {
            const p = this.blobPath(fileId)
            if (!existsSync(p)) {
              return jsonResponse({ error: { code: 404, message: 'File content not found' } }, 404)
            }
            const buf = readFileSync(p)
            return new Response(new Uint8Array(buf), {
              status: 200,
              headers: {
                'Content-Type': entry.mimeType,
                'Content-Length': String(buf.length)
              }
            })
          }
          return jsonResponse({
            id: entry.id,
            name: entry.name,
            mimeType: entry.mimeType,
            size: String(entry.size)
          })
        }
        if (method === 'DELETE') {
          if (entry) {
            this.removeEntry(fileId)
            const p = this.blobPath(fileId)
            if (existsSync(p)) rmSync(p, { force: true })
            this.markStateDirty()
          }
          return new Response(null, { status: 204 })
        }
      }

      return jsonResponse(
        {
          error: {
            code: 404,
            message: `Unsupported simulated Drive route: ${method} ${url.pathname}`
          }
        },
        404
      )
    }
    return simFetch as typeof fetch
  }
}
