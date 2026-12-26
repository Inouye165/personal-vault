import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { open } from 'node:fs/promises'
import * as http from 'node:http'
import * as https from 'node:https'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { PeopleModelStatusDto } from '../../../shared/validation/people-ipc-schemas'
import { TestModeRestrictionError } from '../../test-mode'
import { normalizePathForComparison } from '../hashing/path-security'
import {
  PEOPLE_APPROVED_DOWNLOAD_HOSTS,
  PEOPLE_MODEL_ARTIFACTS,
  type PeopleModelArtifactSpec
} from './manifest'

export interface PeopleModelManagerOptions {
  readonly modelsRootDir: string
  readonly settingsPath: string
  readonly artifacts?: readonly PeopleModelArtifactSpec[]
  readonly autoDetectDirs?: readonly string[]
  readonly baseDownloadUrl?: string
  readonly allowedHosts?: readonly string[]
  readonly allowLoopbackHttpForTests?: boolean
  readonly assertPathAllowed?: (targetPath: string, purpose: string) => string
}

interface PersistedPeopleSettings {
  readonly executionProvider?: 'auto' | 'dml' | 'cpu'
  readonly optedIn?: boolean
}

const ACTIVE_BUNDLE_DIR = 'active'
const SOCKET_INACTIVITY_TIMEOUT_MS = 30_000

function assertSafeNoSymlinkChain(rootDir: string, targetPath: string): void {
  const relFromRoot = relative(rootDir, targetPath)
  if (relFromRoot && (relFromRoot.startsWith('..') || isAbsolute(relFromRoot))) {
    throw new Error('Target path escapes root directory')
  }
  const rootStat = lstatSync(rootDir)
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Symbolic link or junction rejected: ${rootDir}`)
  }
  const segments = relFromRoot.split(/[\\/]+/).filter(Boolean)
  let cur = rootDir
  for (const seg of segments) {
    cur = join(cur, seg)
    const st = lstatSync(cur)
    if (st.isSymbolicLink()) {
      throw new Error(`Symbolic link or junction rejected: ${cur}`)
    }
  }
  const canonicalRoot = realpathSync(rootDir)
  const canonicalTarget = realpathSync(targetPath)
  const canonicalRel = relative(
    normalizePathForComparison(canonicalRoot),
    normalizePathForComparison(canonicalTarget)
  )
  if (canonicalRel && (canonicalRel.startsWith('..') || isAbsolute(canonicalRel))) {
    throw new Error('Canonical path escapes root directory via reparse point')
  }
}

async function verifyArtifactFile(
  rootDir: string,
  filePath: string,
  expectedByteSize: number,
  expectedSha256: string
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  try {
    if (!existsSync(filePath)) {
      return { ok: false, error: `Missing artifact at ${filePath}` }
    }
    assertSafeNoSymlinkChain(rootDir, filePath)
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, error: `Artifact is not a regular file: ${filePath}` }
    }
    if (st.size !== expectedByteSize) {
      return {
        ok: false,
        error: `Byte size mismatch: expected ${expectedByteSize}, found ${st.size}`
      }
    }
    const handle = await open(filePath, 'r')
    try {
      const hash = createHash('sha256')
      const buf = Buffer.allocUnsafe(64 * 1024)
      let total = 0
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, total)
        if (bytesRead <= 0) break
        hash.update(buf.subarray(0, bytesRead))
        total += bytesRead
      }
      if (total !== expectedByteSize) {
        return {
          ok: false,
          error: `Read size mismatch: expected ${expectedByteSize}, read ${total}`
        }
      }
      const digest = hash.digest('hex').toLowerCase()
      if (digest !== expectedSha256.toLowerCase()) {
        return {
          ok: false,
          error: `SHA-256 checksum mismatch: expected ${expectedSha256}, found ${digest}`
        }
      }
      return { ok: true }
    } finally {
      await handle.close()
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export class PeopleModelManager {
  private readonly modelsRootDir: string
  private readonly settingsPath: string
  private readonly artifacts: readonly PeopleModelArtifactSpec[]
  private readonly autoDetectDirs: readonly string[]
  private readonly baseDownloadUrl: string | null
  private readonly allowedHosts: Set<string>
  private readonly allowLoopbackHttpForTests: boolean
  private readonly assertPathAllowed?: (targetPath: string, purpose: string) => string
  private readonly totalBytes: number

  private state: PeopleModelStatusDto['state'] = 'unprovisioned'
  private humanReady = false
  private petReady = false
  private downloadedBytes = 0
  private executionProvider: 'auto' | 'dml' | 'cpu' = 'auto'
  private activeProviderDescription: string | null = null
  private optedIn = false
  private error: string | null = null
  private activeAbortController: AbortController | null = null
  private activeInstallSubdir: string | null = null
  private listeners = new Set<(status: PeopleModelStatusDto) => void>()

  public constructor(options: PeopleModelManagerOptions) {
    this.modelsRootDir = resolve(options.modelsRootDir)
    this.settingsPath = resolve(options.settingsPath)
    this.artifacts = options.artifacts ?? PEOPLE_MODEL_ARTIFACTS
    this.autoDetectDirs = (options.autoDetectDirs ?? []).map((d) => resolve(d))
    this.baseDownloadUrl = options.baseDownloadUrl ?? null
    this.allowedHosts = new Set(
      (options.allowedHosts ?? PEOPLE_APPROVED_DOWNLOAD_HOSTS).map((h) => h.toLowerCase())
    )
    this.allowLoopbackHttpForTests = options.allowLoopbackHttpForTests ?? false
    this.assertPathAllowed = options.assertPathAllowed
    this.totalBytes = this.artifacts.reduce((acc, a) => acc + a.byteSize, 0)
  }

  public onStatus(cb: (status: PeopleModelStatusDto) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private emitStatus(): void {
    const snap = this.getStatus()
    for (const cb of this.listeners) {
      try {
        cb(snap)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  public getStatus(): PeopleModelStatusDto {
    return {
      state: this.state,
      humanReady: this.humanReady,
      petReady: this.petReady,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      installDir:
        this.humanReady || this.petReady ? (this.activeInstallSubdir ?? this.modelsRootDir) : null,
      executionProvider: this.executionProvider,
      activeProviderDescription: this.activeProviderDescription,
      error: this.error,
      details: {
        humanModelLabel: 'Face Detection (YuNet) + Face Recognition (SFace)',
        petModelLabel: 'Animal Detection (RT-DETR) + Pet Features (DINOv2)',
        experimentalPetNote:
          'Pet recognition uses conservative matching for similar-looking dogs and routes uncertain matches to review.'
      }
    }
  }

  public getExecutionProviderPreference(): 'auto' | 'dml' | 'cpu' {
    return this.executionProvider
  }

  public setActiveProviderDescription(description: string | null): void {
    this.activeProviderDescription = description
    this.emitStatus()
  }

  public hasOptedIn(): boolean {
    return this.optedIn
  }

  public markOptedIn(): void {
    if (this.optedIn) return
    this.optedIn = true
    this.saveSettings()
  }

  private loadSettings(): void {
    if (this.assertPathAllowed) {
      this.assertPathAllowed(this.settingsPath, 'People & Pets settings file')
    }
    try {
      if (!existsSync(this.settingsPath)) return
      const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as PersistedPeopleSettings
      if (
        parsed.executionProvider === 'auto' ||
        parsed.executionProvider === 'dml' ||
        parsed.executionProvider === 'cpu'
      ) {
        this.executionProvider = parsed.executionProvider
      }
      if (typeof parsed.optedIn === 'boolean') {
        this.optedIn = parsed.optedIn
      }
    } catch (err) {
      if (err instanceof TestModeRestrictionError) throw err
    }
  }

  private saveSettings(): void {
    if (this.assertPathAllowed) {
      this.assertPathAllowed(this.settingsPath, 'People & Pets settings file')
    }
    try {
      mkdirSync(dirname(this.settingsPath), { recursive: true })
      const tmp = `${this.settingsPath}.${randomUUID()}.tmp`
      writeFileSync(
        tmp,
        JSON.stringify(
          {
            executionProvider: this.executionProvider,
            optedIn: this.optedIn
          },
          null,
          2
        ),
        'utf8'
      )
      renameSync(tmp, this.settingsPath)
    } catch (err) {
      if (err instanceof TestModeRestrictionError) throw err
    }
  }

  public setExecutionProvider(provider: 'auto' | 'dml' | 'cpu'): void {
    this.executionProvider = provider
    this.saveSettings()
    this.emitStatus()
  }

  public getResolvedArtifactPaths(): {
    readonly yunetPath: string | null
    readonly sfacePath: string | null
    readonly rtdetrPath: string | null
    readonly dinov2Path: string | null
  } {
    const baseDir = this.activeInstallSubdir ?? join(this.modelsRootDir, ACTIVE_BUNDLE_DIR)
    const resolveKey = (key: PeopleModelArtifactSpec['key']): string | null => {
      const spec = this.artifacts.find((a) => a.key === key)
      if (!spec) return null
      const bundlePath = join(baseDir, spec.relativePath)
      if (existsSync(bundlePath)) return bundlePath
      const legacyPath = join(this.modelsRootDir, spec.relativePath)
      return existsSync(legacyPath) ? legacyPath : null
    }
    return {
      yunetPath: this.humanReady ? resolveKey('yunet') : null,
      sfacePath: this.humanReady ? resolveKey('sface') : null,
      rtdetrPath: this.petReady ? resolveKey('rtdetr_q') : null,
      dinov2Path: this.petReady ? resolveKey('dinov2_small') : null
    }
  }

  private cleanupLeftoverTempDirs(): void {
    if (!existsSync(this.modelsRootDir)) return
    try {
      for (const entry of readdirSync(this.modelsRootDir)) {
        if (entry.startsWith('.staging-') || entry.startsWith('.backup-')) {
          rmSync(join(this.modelsRootDir, entry), { recursive: true, force: true })
        }
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  public async initialize(): Promise<PeopleModelStatusDto> {
    this.loadSettings()
    if (this.assertPathAllowed) {
      this.assertPathAllowed(this.modelsRootDir, 'People & Pets models directory')
    }
    this.cleanupLeftoverTempDirs()

    const installed = await this.verifyInstalledModels()
    if (installed.allReady) {
      return this.getStatus()
    }

    // Attempt silent auto-detection from configured pre-staged directories without failing state if absent/empty
    for (const candidateDir of this.autoDetectDirs) {
      if (!existsSync(candidateDir)) continue
      try {
        const hasAll = await this.folderContainsAllVerifiedArtifacts(candidateDir)
        if (!hasAll) continue
        const res = await this.importFromFolder(candidateDir)
        if (res.state === 'ready') return res
      } catch {
        // Leave state cleanly unprovisioned if optional candidate isn't complete
      }
    }

    return this.getStatus()
  }

  private async folderContainsAllVerifiedArtifacts(folderDir: string): Promise<boolean> {
    try {
      const resolvedSource = resolve(folderDir)
      const rootStat = lstatSync(resolvedSource)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
      for (const spec of this.artifacts) {
        const candidates = [
          join(resolvedSource, spec.relativePath),
          join(resolvedSource, spec.hfCacheSubpath),
          join(resolvedSource, spec.fileName)
        ]
        let found = false
        for (const cand of candidates) {
          if (!existsSync(cand)) continue
          const res = await verifyArtifactFile(resolvedSource, cand, spec.byteSize, spec.sha256)
          if (res.ok) {
            found = true
            break
          }
        }
        if (!found) return false
      }
      return true
    } catch {
      return false
    }
  }

  private async verifyInstalledModels(): Promise<{ readonly allReady: boolean }> {
    const candidateDirs = [join(this.modelsRootDir, ACTIVE_BUNDLE_DIR), this.modelsRootDir]
    let bestDir: string | null = null
    let bestHumanOk = false
    let bestPetOk = false
    let bestBytes = 0
    const corruptErrors: string[] = []

    for (const rootCandidate of candidateDirs) {
      if (!existsSync(rootCandidate)) continue
      const rootStat = lstatSync(rootCandidate)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue

      let humanOk = true
      let petOk = true
      let verifiedBytes = 0
      const candidateCorrupt: string[] = []
      for (const spec of this.artifacts) {
        const target = join(rootCandidate, spec.relativePath)
        const targetExists = existsSync(target)
        const okRes = await verifyArtifactFile(rootCandidate, target, spec.byteSize, spec.sha256)
        if (okRes.ok) {
          verifiedBytes += spec.byteSize
        } else {
          if (targetExists) {
            candidateCorrupt.push(`${spec.label}: ${okRes.error}`)
          }
          if (spec.group === 'human') humanOk = false
          else petOk = false
        }
      }

      if (verifiedBytes > bestBytes || (humanOk && petOk)) {
        bestDir = rootCandidate
        bestHumanOk = humanOk
        bestPetOk = petOk
        bestBytes = verifiedBytes
        corruptErrors.length = 0
        corruptErrors.push(...candidateCorrupt)
        if (humanOk && petOk) break
      } else if (corruptErrors.length === 0 && candidateCorrupt.length > 0) {
        corruptErrors.push(...candidateCorrupt)
      }
    }

    this.activeInstallSubdir = bestDir
    this.humanReady = bestHumanOk
    this.petReady = bestPetOk
    this.downloadedBytes = bestBytes
    if (bestHumanOk && bestPetOk) {
      this.state = 'ready'
      this.error = null
    } else if (corruptErrors.length > 0) {
      this.state = 'error'
      this.error = `Cached recognition model failed integrity verification and needs to be re-downloaded. (${corruptErrors[0]})`
    } else {
      this.state = 'unprovisioned'
      this.error = null
    }
    this.emitStatus()
    return { allReady: bestHumanOk && bestPetOk }
  }

  private resolveDownloadUrl(spec: PeopleModelArtifactSpec): string {
    if (this.baseDownloadUrl) {
      const cleanBase = this.baseDownloadUrl.replace(/\/+$/, '')
      return `${cleanBase}/${spec.downloadUrlPath}`
    }
    return `https://huggingface.co/${spec.downloadUrlPath}`
  }

  private validateDownloadUrl(rawUrl: string): URL {
    const u = new URL(rawUrl)
    const hostname = u.hostname.toLowerCase()
    const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost'
    if (
      u.protocol !== 'https:' &&
      !(this.allowLoopbackHttpForTests && u.protocol === 'http:' && isLoopback)
    ) {
      throw new Error(`Rejected insecure or unapproved download protocol: ${u.protocol}`)
    }
    if (!this.allowedHosts.has(hostname)) {
      throw new Error(`Rejected unapproved download host: ${u.hostname}`)
    }
    return u
  }

  private async downloadFileWithRedirects(
    urlString: string,
    destPath: string,
    expectedBytes: number,
    signal: AbortSignal,
    onChunkBytes: (delta: number) => void,
    redirectCount = 0
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('Model setup cancelled')
    }
    if (redirectCount > 6) {
      throw new Error('Too many HTTP redirects during model download')
    }
    const url = this.validateDownloadUrl(urlString)
    const mod = url.protocol === 'https:' ? https : http

    await new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false
      const settle = (err?: unknown): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (err !== undefined) {
          rejectPromise(err instanceof Error ? err : new Error(String(err)))
        } else {
          resolvePromise()
        }
      }

      let responseStarted = false
      const req = mod.get(
        url,
        {
          headers: { 'User-Agent': 'PersonalVault/1.0' }
        },
        (res) => {
          const code = res.statusCode ?? 0
          if (code >= 300 && code < 400 && res.headers.location) {
            res.resume()
            let nextUrl: string
            try {
              nextUrl = new URL(res.headers.location, url).toString()
            } catch (err) {
              settle(err)
              return
            }
            void this.downloadFileWithRedirects(
              nextUrl,
              destPath,
              expectedBytes,
              signal,
              onChunkBytes,
              redirectCount + 1
            )
              .then(() => settle())
              .catch(settle)
            return
          }

          if (code !== 200) {
            res.resume()
            settle(new Error(`Model server returned HTTP ${code}`))
            return
          }

          mkdirSync(dirname(destPath), { recursive: true })
          responseStarted = true
          let totalReceived = 0
          let activeFileTask: Promise<void> | null = null

          activeFileTask = (async () => {
            const handle = await open(destPath, 'w')
            try {
              for await (const chunk of res) {
                if (signal.aborted) {
                  throw new Error('Model setup cancelled')
                }
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                totalReceived += buf.length
                if (totalReceived > expectedBytes) {
                  throw new Error('Download exceeded expected artifact size')
                }
                await handle.write(buf)
                onChunkBytes(buf.length)
              }
            } finally {
              await handle.close()
            }
          })()
          activeFileTask.then(() => settle()).catch(settle)
          signal.addEventListener(
            'abort',
            () => {
              void activeFileTask?.finally(() => settle(new Error('Model setup cancelled')))
            },
            { once: true }
          )
        }
      )

      const onAbort = (): void => {
        req.destroy(new Error('Model setup cancelled'))
        if (!responseStarted) {
          settle(new Error('Model setup cancelled'))
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      req.setTimeout(SOCKET_INACTIVITY_TIMEOUT_MS, () => {
        req.destroy(new Error('Model download timed out waiting for server response'))
      })
      req.on('error', (err) => {
        if (!signal.aborted) settle(err)
      })
    })
  }

  public async downloadAllModels(): Promise<PeopleModelStatusDto> {
    if (this.state === 'downloading' || this.state === 'verifying') {
      return this.getStatus()
    }
    if (this.assertPathAllowed) {
      this.assertPathAllowed(this.modelsRootDir, 'People & Pets models directory')
    }

    mkdirSync(this.modelsRootDir, { recursive: true })
    const stagingDir = join(this.modelsRootDir, `.staging-${randomUUID()}`)
    mkdirSync(stagingDir, { recursive: true })

    const controller = new AbortController()
    this.activeAbortController = controller
    this.state = 'downloading'
    this.error = null
    this.downloadedBytes = 0
    this.emitStatus()

    try {
      const currentActive = this.activeInstallSubdir ?? join(this.modelsRootDir, ACTIVE_BUNDLE_DIR)
      let runningBytes = 0
      for (const spec of this.artifacts) {
        if (controller.signal.aborted) {
          throw new Error('Model setup cancelled')
        }
        const existingTarget = join(currentActive, spec.relativePath)
        const existingValid =
          existsSync(currentActive) && existsSync(existingTarget)
            ? await verifyArtifactFile(currentActive, existingTarget, spec.byteSize, spec.sha256)
            : { ok: false as const, error: 'Not cached' }
        const stagedTarget = join(stagingDir, spec.relativePath)
        mkdirSync(dirname(stagedTarget), { recursive: true })

        if (existingValid.ok) {
          copyFileSync(existingTarget, stagedTarget)
          runningBytes += spec.byteSize
          this.downloadedBytes = runningBytes
          this.emitStatus()
          continue
        }

        const artifactBaseBytes = runningBytes
        let artifactBytes = 0
        await this.downloadFileWithRedirects(
          this.resolveDownloadUrl(spec),
          stagedTarget,
          spec.byteSize,
          controller.signal,
          (delta) => {
            artifactBytes += delta
            this.downloadedBytes = Math.min(this.totalBytes, artifactBaseBytes + artifactBytes)
            this.emitStatus()
          }
        )
        runningBytes += spec.byteSize

        this.state = 'verifying'
        this.emitStatus()
        const check = await verifyArtifactFile(stagingDir, stagedTarget, spec.byteSize, spec.sha256)
        if (!check.ok) {
          throw new Error(`${spec.label}: ${check.error}`)
        }
        this.state = 'downloading'
        this.downloadedBytes = runningBytes
        this.emitStatus()
      }

      this.promoteStagedBundle(stagingDir)
      await this.verifyInstalledModels()
      return this.getStatus()
    } catch (err) {
      try {
        rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Best-effort cleanup; initialize() also removes leftover .staging-* dirs
      }
      const cancelled = controller.signal.aborted
      this.state = cancelled ? 'unprovisioned' : 'error'
      this.error = cancelled ? null : err instanceof Error ? err.message : String(err)
      this.emitStatus()
      return this.getStatus()
    } finally {
      this.activeAbortController = null
    }
  }

  public cancelDownload(): void {
    this.activeAbortController?.abort()
  }

  public shutdown(): void {
    this.cancelDownload()
  }

  public async importFromFolder(sourceDir: string): Promise<PeopleModelStatusDto> {
    if (this.state === 'downloading' || this.state === 'verifying') {
      return this.getStatus()
    }
    if (this.assertPathAllowed) {
      this.assertPathAllowed(this.modelsRootDir, 'People & Pets models directory')
      this.assertPathAllowed(sourceDir, 'People & Pets offline model folder')
    }
    const resolvedSource = resolve(sourceDir)
    if (!existsSync(resolvedSource)) {
      this.state = 'error'
      this.error = 'Selected model folder does not exist.'
      this.emitStatus()
      return this.getStatus()
    }
    const rootStat = lstatSync(resolvedSource)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      this.state = 'error'
      this.error = 'Selected model path is not a safe directory.'
      this.emitStatus()
      return this.getStatus()
    }

    mkdirSync(this.modelsRootDir, { recursive: true })
    const stagingDir = join(this.modelsRootDir, `.staging-import-${randomUUID()}`)
    mkdirSync(stagingDir, { recursive: true })
    this.state = 'verifying'
    this.error = null
    this.emitStatus()

    try {
      for (const spec of this.artifacts) {
        const candidates = [
          join(resolvedSource, spec.relativePath),
          join(resolvedSource, spec.hfCacheSubpath),
          join(resolvedSource, spec.fileName)
        ]
        let verifiedCandidate: string | null = null
        let lastErr = `Missing ${spec.fileName}`
        for (const cand of candidates) {
          if (!existsSync(cand)) continue
          const res = await verifyArtifactFile(resolvedSource, cand, spec.byteSize, spec.sha256)
          if (res.ok) {
            verifiedCandidate = cand
            break
          }
          lastErr = res.error
        }
        if (!verifiedCandidate) {
          throw new Error(`${spec.label}: ${lastErr}`)
        }
        const stagedTarget = join(stagingDir, spec.relativePath)
        mkdirSync(dirname(stagedTarget), { recursive: true })
        copyFileSync(verifiedCandidate, stagedTarget)
      }

      this.promoteStagedBundle(stagingDir)
      await this.verifyInstalledModels()
      return this.getStatus()
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true })
      this.state = 'error'
      this.error = err instanceof Error ? err.message : String(err)
      this.emitStatus()
      return this.getStatus()
    }
  }

  private promoteStagedBundle(stagingDir: string): void {
    const installDir = join(this.modelsRootDir, ACTIVE_BUNDLE_DIR)
    const backupDir = join(this.modelsRootDir, `.backup-${randomUUID()}`)
    let movedExistingToBackup = false
    try {
      if (existsSync(installDir)) {
        renameSync(installDir, backupDir)
        movedExistingToBackup = true
      }
      renameSync(stagingDir, installDir)
      if (movedExistingToBackup && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true })
      }
    } catch (err) {
      if (movedExistingToBackup && existsSync(backupDir) && !existsSync(installDir)) {
        try {
          renameSync(backupDir, installDir)
        } catch {
          // Best-effort rollback
        }
      }
      throw err
    }
  }
}
