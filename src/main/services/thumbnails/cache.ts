/**
 * Personal Vault — Disposable Disk Cache for Thumbnails (Stage 5A)
 *
 * Implements bounded, atomic, disposable thumbnail disk storage with
 * LRU eviction obeying strict budget limits. Never deletes or mutates
 * source files, vault files, or unrelated items.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  lstatSync,
  unlinkSync,
  writeFileSync,
  realpathSync,
  promises as fsPromises
} from 'node:fs'
import { join, resolve, dirname, parse, relative, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import {
  THUMBNAIL_LIMITS,
  type ThumbnailCacheKeyParams,
  type ThumbnailDiskCacheOptions
} from './types'

export function readWebPDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (!buffer || buffer.length < 30) return null
  const riff = buffer.toString('ascii', 0, 4)
  const webp = buffer.toString('ascii', 8, 12)
  if (riff !== 'RIFF' || webp !== 'WEBP') {
    return null
  }
  const chunkHeader = buffer.toString('ascii', 12, 16)
  if (chunkHeader === 'VP8 ') {
    if (buffer.length < 30) return null
    const width = buffer.readUInt16LE(26) & 0x3fff
    const height = buffer.readUInt16LE(28) & 0x3fff
    if (width === 0 || height === 0) return null
    return { width, height }
  } else if (chunkHeader === 'VP8L') {
    if (buffer.length < 25) return null
    const b0 = buffer[21] ?? 0
    const b1 = buffer[22] ?? 0
    const b2 = buffer[23] ?? 0
    const b3 = buffer[24] ?? 0
    const width = 1 + (((b1 & 0x3f) << 8) | b0)
    const height = 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
    if (width === 0 || height === 0) return null
    return { width, height }
  } else if (chunkHeader === 'VP8X') {
    if (buffer.length < 30) return null
    const width = 1 + buffer.readUIntLE(24, 3)
    const height = 1 + buffer.readUIntLE(27, 3)
    if (width === 0 || height === 0) return null
    return { width, height }
  }
  return null
}

export function hasValidWebPStructure(
  buffer: Buffer,
  maxBytes: number = THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES
): { width: number; height: number } | null {
  if (!buffer || buffer.length <= 30 || buffer.length > maxBytes) {
    return null
  }
  const dims = readWebPDimensions(buffer)
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > THUMBNAIL_LIMITS.MAX_DIMENSION_PX ||
    dims.height > THUMBNAIL_LIMITS.MAX_DIMENSION_PX
  ) {
    return null
  }
  const riffSize = buffer.readUInt32LE(4)
  if (riffSize + 8 > buffer.length || riffSize + 9 < buffer.length) {
    return null
  }
  const chunkHeader = buffer.toString('ascii', 12, 16)
  if (chunkHeader === 'VP8 ') {
    // VP8 keyframe requires valid 3-byte frame tag with non-zero first partition and 0x9d 0x01 0x2a start code
    const frameTag = buffer[20]! | (buffer[21]! << 8) | (buffer[22]! << 16)
    const isKeyframe = (frameTag & 1) === 0
    const firstPartSize = frameTag >> 5
    const hasStartCode = buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a
    if (!isKeyframe || firstPartSize <= 0 || !hasStartCode) {
      return null
    }
  }
  return dims
}

export async function validateWebPIntegrity(
  buffer: Buffer,
  maxBytes: number = THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES
): Promise<{ width: number; height: number } | null> {
  if (!buffer || buffer.length < 30 || buffer.length > maxBytes) {
    return null
  }
  const dims = readWebPDimensions(buffer)
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > THUMBNAIL_LIMITS.MAX_DIMENSION_PX ||
    dims.height > THUMBNAIL_LIMITS.MAX_DIMENSION_PX
  ) {
    return null
  }
  try {
    const meta = await sharp(buffer).metadata()
    if (
      meta.format !== 'webp' ||
      !meta.width ||
      !meta.height ||
      meta.width > THUMBNAIL_LIMITS.MAX_DIMENSION_PX ||
      meta.height > THUMBNAIL_LIMITS.MAX_DIMENSION_PX
    ) {
      return null
    }
    await sharp(buffer).stats()
    return { width: meta.width, height: meta.height }
  } catch {
    return null
  }
}

function assertCacheDirContainment(cacheDir: string): void {
  const resolved = resolve(cacheDir)
  const root = parse(resolved).root
  let current = root
  const rel = relative(root, resolved)
  if (rel) {
    const parts = rel.split(sep)
    for (const part of parts) {
      current = join(current, part)
      if (existsSync(current)) {
        const st = lstatSync(current)
        if (st.isSymbolicLink()) {
          throw new Error(
            `Symlink or junction redirection rejected in cache path segment: "${current}"`
          )
        }
      }
    }
  }
}

function validateCacheSeparation(
  cacheDir: string,
  sourceRoots?: readonly string[] | (() => readonly string[]),
  vaultPath?: string | (() => string | null)
): void {
  let canonicalCache: string
  try {
    canonicalCache = realpathSync(cacheDir)
  } catch {
    canonicalCache = resolve(cacheDir)
  }

  const effectiveRoots = typeof sourceRoots === 'function' ? sourceRoots() : sourceRoots
  if (effectiveRoots) {
    for (const root of effectiveRoots) {
      let canonicalRoot: string
      try {
        canonicalRoot = realpathSync(root)
      } catch {
        canonicalRoot = resolve(root)
      }
      if (
        canonicalCache === canonicalRoot ||
        canonicalCache.startsWith(canonicalRoot + '\\') ||
        canonicalCache.startsWith(canonicalRoot + '/') ||
        canonicalRoot.startsWith(canonicalCache + '\\') ||
        canonicalRoot.startsWith(canonicalCache + '/')
      ) {
        throw new Error(`Cache directory "${cacheDir}" overlaps with source root "${root}"`)
      }
    }
  }

  const effectiveVault = typeof vaultPath === 'function' ? vaultPath() : vaultPath
  if (effectiveVault) {
    let canonicalVault: string
    try {
      canonicalVault = realpathSync(effectiveVault)
    } catch {
      canonicalVault = resolve(effectiveVault)
    }
    if (
      canonicalCache === canonicalVault ||
      canonicalCache.startsWith(canonicalVault + '\\') ||
      canonicalCache.startsWith(canonicalVault + '/') ||
      canonicalVault.startsWith(canonicalCache + '\\') ||
      canonicalVault.startsWith(canonicalCache + '/')
    ) {
      throw new Error(
        `Cache directory "${cacheDir}" overlaps with vault directory "${effectiveVault}"`
      )
    }
  }
}

const SEPARATION_CACHE_TTL_MS = 5_000
const THUMB_FILE_PATTERN = /^[0-9a-fA-F]{64}\.thumb$/
const STAGING_FILE_PATTERN =
  /^\.thumb_tmp_\d+_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

interface CachedSeparationValidation {
  readonly key: string
  readonly dirId: string | null
  readonly verifiedAtMs: number
}

interface LruIndexEntry {
  byteSize: number
  mtimeMs: number
}

export class ThumbnailDiskCache {
  private readonly cacheDir: string
  private readonly maxSizeBytes: number
  private readonly maxThumbnailSizeBytes: number
  private readonly sourceRoots?: readonly string[] | (() => readonly string[])
  private readonly vaultPath?: string | (() => string | null)
  private readonly customValidator?:
    | ((
        buffer: Buffer
      ) =>
        | Promise<{ width: number; height: number } | null>
        | { width: number; height: number }
        | null)
    | false
  private readonly customRenameFile?: (tempPath: string, targetPath: string) => Promise<void>
  private readonly maxRetryAttempts: number
  private readonly retryBaseDelayMs: number
  private isAborted = false
  private readonly activeAbortCallbacks = new Set<() => void>()
  private putQueue: Promise<void> = Promise.resolve()

  private cachedValidation: CachedSeparationValidation | null = null
  private lruIndex: Map<string, LruIndexEntry> | null = null
  private indexEpoch = 0
  private readonly keyGenerations = new Map<string, number>()
  private totalBytes = 0
  private stagingBytes = 0

  constructor(options: ThumbnailDiskCacheOptions) {
    if (!options.cacheDir || typeof options.cacheDir !== 'string') {
      throw new TypeError('cacheDir must be a non-empty string')
    }
    this.cacheDir = resolve(options.cacheDir)
    this.maxSizeBytes = options.maxSizeBytes ?? THUMBNAIL_LIMITS.DISK_CACHE_BUDGET_BYTES
    this.maxThumbnailSizeBytes =
      options.maxThumbnailSizeBytes ?? THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES
    this.sourceRoots = options.sourceRoots
    this.vaultPath = options.vaultPath
    this.customValidator = options.validateBuffer
    this.customRenameFile = options.renameFile
    this.maxRetryAttempts = options.maxRetryAttempts ?? 5
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 15

    this.assertSeparationAndContainment()

    if (!existsSync(this.cacheDir)) {
      mkdirSync(this.cacheDir, { recursive: true })
    }
  }

  public abort(): void {
    this.isAborted = true
    for (const cb of this.activeAbortCallbacks) {
      cb()
    }
    this.activeAbortCallbacks.clear()
  }

  private async validateIntegrity(
    buffer: Buffer
  ): Promise<{ width: number; height: number } | null> {
    if (this.customValidator === false) {
      return hasValidWebPStructure(buffer, this.maxThumbnailSizeBytes)
    }
    if (typeof this.customValidator === 'function') {
      try {
        return await this.customValidator(buffer)
      } catch {
        return null
      }
    }
    return validateWebPIntegrity(buffer, this.maxThumbnailSizeBytes)
  }

  public initialize(): void {
    this.assertSeparationAndContainment(true)
    if (!existsSync(this.cacheDir)) {
      mkdirSync(this.cacheDir, { recursive: true })
    }
    this.rebuildLruIndex()
  }

  public has(key: string): boolean {
    try {
      this.assertValidKey(key)
      const filePath = join(this.cacheDir, `${key}.thumb`)
      if (!existsSync(filePath)) return false
      const st = lstatSync(filePath)
      return (
        !st.isSymbolicLink() && st.isFile() && st.size > 30 && st.size <= this.maxThumbnailSizeBytes
      )
    } catch {
      return false
    }
  }

  public async hasAsync(key: string): Promise<boolean> {
    try {
      this.assertValidKey(key)
      const filePath = join(this.cacheDir, `${key}.thumb`)
      const st = await fsPromises.lstat(filePath)
      return (
        !st.isSymbolicLink() && st.isFile() && st.size > 30 && st.size <= this.maxThumbnailSizeBytes
      )
    } catch {
      return false
    }
  }

  private assertSeparationAndContainment(force = false): void {
    const effectiveRoots =
      typeof this.sourceRoots === 'function' ? this.sourceRoots() : this.sourceRoots
    const effectiveVault = typeof this.vaultPath === 'function' ? this.vaultPath() : this.vaultPath
    const normKey = (p: string): string => {
      const resolved = resolve(p)
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
    const statId = (p: string): string => {
      try {
        const st = lstatSync(p)
        if (st.isSymbolicLink()) return 'symlink'
        return `${st.dev}:${st.ino}`
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'err'
      }
    }
    const normalizedRootsKey = effectiveRoots
      ? effectiveRoots
          .map((r) => `${normKey(r)}#${statId(r)}`)
          .sort()
          .join('\0')
      : ''
    const normalizedVaultKey = effectiveVault
      ? `${normKey(effectiveVault)}#${statId(effectiveVault)}`
      : ''
    const key = `${normKey(this.cacheDir)}\u0001${normalizedRootsKey}\u0001${normalizedVaultKey}`

    // Single fast lstat on cacheDir itself catches a newly introduced symlink/junction immediately.
    let dirId: string | null = null
    try {
      const st = lstatSync(this.cacheDir)
      if (st.isSymbolicLink()) {
        this.cachedValidation = null
        throw new Error(
          `Symlink or junction redirection rejected in cache path segment: "${this.cacheDir}"`
        )
      }
      dirId = `${st.dev}:${st.ino}`
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        this.cachedValidation = null
        throw err
      }
    }

    const now = Date.now()
    if (
      !force &&
      this.cachedValidation !== null &&
      this.cachedValidation.key === key &&
      this.cachedValidation.dirId === dirId &&
      now - this.cachedValidation.verifiedAtMs < SEPARATION_CACHE_TTL_MS
    ) {
      return
    }

    this.cachedValidation = null
    assertCacheDirContainment(this.cacheDir)
    validateCacheSeparation(this.cacheDir, effectiveRoots, effectiveVault ?? undefined)
    this.cachedValidation = { key, dirId, verifiedAtMs: now }
  }

  public getCacheDir(): string {
    return this.cacheDir
  }

  /**
   * Deterministically computes a 64-hex SHA-256 cache key including content hash,
   * size, mtime, and decoder recipe version. Unhashed files bind to locationId
   * and normalized source path to prevent cross-file cache collision.
   */
  public computeCacheKey(params: ThumbnailCacheKeyParams): string {
    let identity: string
    if (params.sha256 && params.sha256.length === 64) {
      identity = `hash:${params.sha256.toLowerCase()}:${params.byteSize}:${params.mtimeMs ?? 'nomtime'}`
    } else {
      const locId = params.locationId !== undefined ? String(params.locationId) : 'noloc'
      const normPath = params.sourcePath ? resolve(params.sourcePath).toLowerCase() : 'nopath'
      identity = `unhashed:${locId}:${normPath}:${params.byteSize}:${params.mtimeMs ?? 'nomtime'}`
    }
    const content = `${identity}:${THUMBNAIL_LIMITS.CACHE_KEY_RECIPE_VERSION}`
    return createHash('sha256').update(content).digest('hex')
  }

  /**
   * Reads a cached thumbnail by key. Validates WebP integrity; returns null
   * and unlinks corrupt or empty cache files.
   */
  public async get(key: string): Promise<Buffer | null> {
    this.assertValidKey(key)
    this.assertSeparationAndContainment()
    const filePath = join(this.cacheDir, `${key}.thumb`)
    const startEpoch = this.indexEpoch
    const startGen = this.keyGenerations.get(key) ?? 0

    try {
      const lstat = await fsPromises.lstat(filePath)
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        await fsPromises.unlink(filePath).catch(() => {})
        this.removeIndexEntry(key)
        return null
      }

      if (lstat.size === 0 || lstat.size > this.maxThumbnailSizeBytes) {
        await fsPromises.unlink(filePath).catch(() => {})
        this.removeIndexEntry(key)
        return null
      }

      const buf = await fsPromises.readFile(filePath)
      if (buf.length === 0 || buf.length > this.maxThumbnailSizeBytes) {
        await fsPromises.unlink(filePath).catch(() => {})
        this.removeIndexEntry(key)
        return null
      }

      const dims = await this.validateIntegrity(buf)
      if (!dims) {
        await fsPromises.unlink(filePath).catch(() => {})
        this.removeIndexEntry(key)
        return null
      }

      // Skip LRU touch if key was evicted, deleted, overwritten, or index rebuilt while awaiting I/O
      if (this.indexEpoch === startEpoch && (this.keyGenerations.get(key) ?? 0) === startGen) {
        const now = new Date()
        this.touchIndexEntry(key, buf.length, now.getTime())
        void fsPromises.utimes(filePath, now, now).catch(() => {})
      }

      return buf
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        this.removeIndexEntry(key)
      }
      return null
    }
  }

  /**
   * Deletes a cached thumbnail file by key if it exists.
   */
  public delete(key: string): void {
    this.assertValidKey(key)
    this.assertSeparationAndContainment()
    const filePath = join(this.cacheDir, `${key}.thumb`)
    try {
      unlinkSync(filePath)
      this.removeIndexEntry(key)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') {
        this.removeIndexEntry(key)
      }
    }
  }

  /**
   * Atomically stores a thumbnail buffer under the given key.
   * Serializes concurrent put operations to prevent budget races.
   */
  public async put(key: string, buffer: Buffer): Promise<void> {
    const previous = this.putQueue
    let releaseLock!: () => void
    this.putQueue = new Promise<void>((r) => {
      releaseLock = r
    })
    try {
      await previous
      await this.executePut(key, buffer)
    } finally {
      releaseLock()
    }
  }

  private async executePut(key: string, buffer: Buffer): Promise<void> {
    if (this.isAborted) {
      throw new Error('Thumbnail cache operation aborted')
    }
    this.assertValidKey(key)
    this.assertSeparationAndContainment()
    if (!buffer || buffer.length === 0) {
      throw new Error('Cannot cache empty thumbnail buffer')
    }

    if (buffer.length > this.maxThumbnailSizeBytes) {
      throw new Error(
        `Thumbnail buffer size (${buffer.length} bytes) exceeds maximum allowed size (${this.maxThumbnailSizeBytes} bytes)`
      )
    }

    // Validate buffer integrity before caching
    const dims = await this.validateIntegrity(buffer)
    if (!dims) {
      throw new Error('Cannot cache invalid or corrupt WebP thumbnail buffer')
    }

    // Reserve capacity before creating temporary staging files (counts existing target and staging bytes)
    this.reserveCapacity(buffer.length)

    const tempName = `.thumb_tmp_${process.pid}_${randomUUID()}`
    const tempPath = join(this.cacheDir, tempName)
    const targetPath = join(this.cacheDir, `${key}.thumb`)
    let stagedBytes = 0

    try {
      // Exclusive creation to prevent collisions (asynchronous write)
      await fsPromises.writeFile(tempPath, buffer, { flag: 'wx' })
      stagedBytes = buffer.length
      this.stagingBytes += stagedBytes

      // Verify written size (asynchronous stat)
      const stat = await fsPromises.stat(tempPath)
      if (stat.size !== buffer.length) {
        throw new Error('Staging thumbnail write incomplete')
      }

      if (process.env.PV_TEST_STAGING_FAILURE === '1') {
        throw new Error('Simulated staging disk failure: ENOSPC')
      }

      const usageRecordFile = process.env.PV_TEST_RECORD_STAGING_USAGE_FILE
      if (usageRecordFile) {
        try {
          const files = readdirSync(this.cacheDir)
          let currentBytes = 0
          for (const f of files) {
            currentBytes += statSync(join(this.cacheDir, f)).size
          }
          writeFileSync(usageRecordFile, String(currentBytes))
        } catch {
          // ignore
        }
      }

      // Narrowly scoped test fixture barrier for deterministic publication interruption
      const barrierSignalFile = process.env.PV_TEST_PUBLICATION_BARRIER_SIGNAL
      if (barrierSignalFile) {
        try {
          writeFileSync(barrierSignalFile, `${tempPath}\n${targetPath}`)
        } catch {
          // ignore
        }
        if (process.env.PV_TEST_PUBLICATION_BARRIER_HOLD === '1') {
          const releaseFile = process.env.PV_TEST_PUBLICATION_BARRIER_RELEASE
          const deadline = Date.now() + 10000
          while (Date.now() < deadline) {
            if (releaseFile && existsSync(releaseFile)) {
              break
            }
            await new Promise((r) => setTimeout(r, 50))
          }
        }
      }

      // Atomic publication with asynchronous operations & nonblocking backoff retry
      await this.publishFile(tempPath, targetPath)
      this.stagingBytes = Math.max(0, this.stagingBytes - stagedBytes)
      stagedBytes = 0
      this.bumpKeyGeneration(key)
      this.touchIndexEntry(key, buffer.length, Date.now())
    } catch (err) {
      if (stagedBytes > 0) {
        try {
          await fsPromises.unlink(tempPath)
          this.stagingBytes = Math.max(0, this.stagingBytes - stagedBytes)
        } catch (unlinkErr) {
          const code = (unlinkErr as NodeJS.ErrnoException | undefined)?.code
          if (code === 'ENOENT') {
            this.stagingBytes = Math.max(0, this.stagingBytes - stagedBytes)
          }
        }
      }
      throw err
    }
  }

  private async publishFile(tempPath: string, targetPath: string): Promise<void> {
    const isWindows = process.platform === 'win32'
    const shouldRetry =
      isWindows ||
      this.customRenameFile !== undefined ||
      process.env.PV_TEST_RENAME_EPERM_COUNT !== undefined
    const maxAttempts = shouldRetry ? this.maxRetryAttempts : 1
    let lastErr: unknown

    const doRename = this.customRenameFile ?? ((temp, target) => fsPromises.rename(temp, target))

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.isAborted) {
        throw new Error('Thumbnail cache operation aborted during publication')
      }

      try {
        if (process.env.PV_TEST_RENAME_EPERM_COUNT !== undefined) {
          const count = parseInt(process.env.PV_TEST_RENAME_EPERM_COUNT, 10)
          if (attempt < count) {
            const err = new Error(
              `EPERM: operation not permitted, rename '${tempPath}' -> '${targetPath}'`
            )
            ;(err as NodeJS.ErrnoException).code = 'EPERM'
            throw err
          }
        }

        await doRename(tempPath, targetPath)
        return
      } catch (err: unknown) {
        lastErr = err
        const code = (err as NodeJS.ErrnoException)?.code
        const isTransient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
        if (shouldRetry && isTransient && attempt < maxAttempts - 1) {
          const delay = this.retryBaseDelayMs * (attempt + 1)
          await new Promise<void>((resolve, reject) => {
            let timer: NodeJS.Timeout | null = null
            const onAbort = (): void => {
              if (timer) clearTimeout(timer)
              this.activeAbortCallbacks.delete(onAbort)
              reject(new Error('Thumbnail cache operation aborted during retry wait'))
            }
            this.activeAbortCallbacks.add(onAbort)

            timer = setTimeout(() => {
              this.activeAbortCallbacks.delete(onAbort)
              if (this.isAborted) {
                reject(new Error('Thumbnail cache operation aborted during retry wait'))
              } else {
                resolve()
              }
            }, delay)
          })
          if (this.isAborted) {
            throw new Error('Thumbnail cache operation aborted during publication', { cause: err })
          }
          continue
        }
        throw err
      }
    }
    throw lastErr
  }

  /**
   * Cleans up abandoned temporary staging files demonstrably owned by this cache.
   * Strictly never touches unrelated files, symlinks, or directories.
   */
  public async cleanupStagingFiles(): Promise<void> {
    const previous = this.putQueue
    let releaseLock!: () => void
    this.putQueue = new Promise<void>((r) => {
      releaseLock = r
    })
    try {
      await previous
      this.executeCleanupStagingFiles()
    } finally {
      releaseLock()
    }
  }

  private executeCleanupStagingFiles(): void {
    this.assertSeparationAndContainment(true)
    const index = new Map<string, LruIndexEntry>()
    const discovered: Array<{ key: string; byteSize: number; mtimeMs: number }> = []
    let thumbBytes = 0
    let remainingStagingBytes = 0

    try {
      const files = readdirSync(this.cacheDir)
      for (const file of files) {
        if (STAGING_FILE_PATTERN.test(file)) {
          const fullPath = join(this.cacheDir, file)
          try {
            if (dirname(fullPath) === this.cacheDir) {
              const st = lstatSync(fullPath)
              if (st.isFile() && !st.isSymbolicLink() && !st.isDirectory()) {
                try {
                  unlinkSync(fullPath)
                } catch (unlinkErr) {
                  const code = (unlinkErr as NodeJS.ErrnoException | undefined)?.code
                  if (code !== 'ENOENT') {
                    remainingStagingBytes += st.size
                  }
                }
              }
            }
          } catch {
            // ignore
          }
        } else if (THUMB_FILE_PATTERN.test(file)) {
          const fullPath = join(this.cacheDir, file)
          try {
            if (dirname(fullPath) === this.cacheDir) {
              const st = lstatSync(fullPath)
              if (st.isFile() && !st.isSymbolicLink() && !st.isDirectory()) {
                discovered.push({
                  key: file.slice(0, -6).toLowerCase(),
                  byteSize: st.size,
                  mtimeMs: st.mtimeMs
                })
                thumbBytes += st.size
              }
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }

    discovered.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of discovered) {
      index.set(entry.key, { byteSize: entry.byteSize, mtimeMs: entry.mtimeMs })
    }
    this.indexEpoch += 1
    this.keyGenerations.clear()
    this.lruIndex = index
    this.totalBytes = thumbBytes
    this.stagingBytes = remainingStagingBytes
  }

  private ensureLruIndex(): Map<string, LruIndexEntry> {
    if (this.lruIndex === null) {
      this.rebuildLruIndex()
    }
    return this.lruIndex!
  }

  private rebuildLruIndex(): void {
    const index = new Map<string, LruIndexEntry>()
    const discovered: Array<{ key: string; byteSize: number; mtimeMs: number }> = []
    let thumbBytes = 0
    let diskStagingBytes = 0

    if (existsSync(this.cacheDir)) {
      try {
        const files = readdirSync(this.cacheDir)
        for (const file of files) {
          if (THUMB_FILE_PATTERN.test(file)) {
            const fullPath = join(this.cacheDir, file)
            try {
              if (dirname(fullPath) === this.cacheDir) {
                const st = lstatSync(fullPath)
                if (st.isFile() && !st.isSymbolicLink() && !st.isDirectory()) {
                  discovered.push({
                    key: file.slice(0, -6).toLowerCase(),
                    byteSize: st.size,
                    mtimeMs: st.mtimeMs
                  })
                  thumbBytes += st.size
                }
              }
            } catch {
              // skip
            }
          } else if (STAGING_FILE_PATTERN.test(file)) {
            const fullPath = join(this.cacheDir, file)
            try {
              if (dirname(fullPath) === this.cacheDir) {
                const st = lstatSync(fullPath)
                if (st.isFile() && !st.isSymbolicLink() && !st.isDirectory()) {
                  diskStagingBytes += st.size
                }
              }
            } catch {
              // skip
            }
          }
        }
      } catch {
        // ignore
      }
    }

    discovered.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of discovered) {
      index.set(entry.key, { byteSize: entry.byteSize, mtimeMs: entry.mtimeMs })
    }
    this.indexEpoch += 1
    this.keyGenerations.clear()
    this.lruIndex = index
    this.totalBytes = thumbBytes
    this.stagingBytes = diskStagingBytes
  }

  private bumpKeyGeneration(key: string): void {
    if (this.keyGenerations.size >= 10_000) {
      this.indexEpoch += 1
      this.keyGenerations.clear()
      return
    }
    this.keyGenerations.set(key, (this.keyGenerations.get(key) ?? 0) + 1)
  }

  private touchIndexEntry(key: string, byteSize: number, mtimeMs: number): void {
    if (this.lruIndex === null) return
    const existing = this.lruIndex.get(key)
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize)
      this.lruIndex.delete(key)
    }
    this.lruIndex.set(key, { byteSize, mtimeMs })
    this.totalBytes += byteSize
  }

  private removeIndexEntry(key: string): void {
    this.bumpKeyGeneration(key)
    if (this.lruIndex === null) return
    const existing = this.lruIndex.get(key)
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize)
      this.lruIndex.delete(key)
    }
  }

  private evictFromIndex(index: Map<string, LruIndexEntry>, neededBytes: number): void {
    const keys = Array.from(index.keys())
    for (const key of keys) {
      if (this.totalBytes + this.stagingBytes + neededBytes <= this.maxSizeBytes) {
        break
      }
      const entry = index.get(key)
      if (!entry) continue
      const fullPath = join(this.cacheDir, `${key}.thumb`)
      try {
        if (process.env.PV_TEST_EVICTION_UNLINK_FAIL === '1') {
          throw new Error('EPERM: operation not permitted, unlink')
        }
        unlinkSync(fullPath)
        this.bumpKeyGeneration(key)
        index.delete(key)
        this.totalBytes = Math.max(0, this.totalBytes - entry.byteSize)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          // Drift recovery: entry already gone on disk
          this.bumpKeyGeneration(key)
          index.delete(key)
          this.totalBytes = Math.max(0, this.totalBytes - entry.byteSize)
        }
        // For non-ENOENT failures (e.g., EPERM), keep entry and cannot subtract bytes
      }
    }
  }

  /**
   * Reserves capacity in the cache before staging/publication using the
   * incremental in-memory LRU index (O(1) per put when within budget).
   * Falls back to a full disk index rebuild only if drift prevents freeing capacity.
   * Counts existing target bytes and staging bytes.
   * Throws if the required capacity exceeds total budget or eviction fails to free enough space.
   */
  private reserveCapacity(neededBytes: number): void {
    if (neededBytes > this.maxSizeBytes) {
      throw new Error(
        `Required thumbnail capacity (${neededBytes} bytes) exceeds total disk cache budget (${this.maxSizeBytes} bytes)`
      )
    }

    const index = this.ensureLruIndex()
    if (this.totalBytes + this.stagingBytes + neededBytes <= this.maxSizeBytes) {
      return
    }

    this.evictFromIndex(index, neededBytes)

    if (
      this.totalBytes + this.stagingBytes + neededBytes > this.maxSizeBytes &&
      process.env.PV_TEST_EVICTION_UNLINK_FAIL !== '1'
    ) {
      // Fallback rebuild once to recover from any external disk drift or deleted files
      this.rebuildLruIndex()
      if (this.totalBytes + this.stagingBytes + neededBytes > this.maxSizeBytes) {
        this.evictFromIndex(this.lruIndex!, neededBytes)
      }
    }

    const currentBytes = this.totalBytes + this.stagingBytes
    if (currentBytes + neededBytes > this.maxSizeBytes) {
      throw new Error(
        `Failed to free sufficient capacity in cache: needed ${neededBytes} bytes, current total ${currentBytes} bytes exceeds budget ${this.maxSizeBytes} bytes`
      )
    }
  }

  private assertValidKey(key: string): void {
    if (!key || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
      throw new Error(`Invalid thumbnail cache key: ${String(key)}`)
    }
  }
}
