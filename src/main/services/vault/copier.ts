/**
 * Personal Vault — Verified Vault Copier and Pipeline (Stage 4)
 */

import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isSameOrDescendantPath } from '../catalog/path-normalization'
import { isTimestampConsistentWithExpectation } from '../hashing/hasher'
import { DestinationCollisionError, VaultOverlapError } from './errors'
import { assertPathContainedInVault } from './containment'
import {
  getManifestAbsolutePath,
  getManifestRelativePath,
  mergeManifestSources,
  readVaultManifestWithHash,
  writeVaultManifest
} from './manifest'
import type {
  CopyFileResult,
  CopyFileToVaultParams,
  VaultManifestManagedCopy,
  VaultManifestSourceEntry
} from './types'

const CHUNK_SIZE = 64 * 1024 // 64 KiB

const WINDOWS_RESERVED_BASENAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function sanitizeFileName(name: string): string {
  // Strip control chars and illegal chars on Windows: <>:"/\|?*
  let clean = Array.from(name)
    .map((c) => (c.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(c) ? '_' : c))
    .join('')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!clean) return 'file.bin'
  if (clean.toLowerCase() === 'manifest.json') {
    return 'content_manifest.json'
  }
  const dotIdx = clean.lastIndexOf('.')
  let base = dotIdx > 0 ? clean.slice(0, dotIdx) : clean
  let ext = dotIdx > 0 ? clean.slice(dotIdx) : ''
  const firstDotIdx = clean.indexOf('.')
  const firstSegment = firstDotIdx > 0 ? clean.slice(0, firstDotIdx) : clean
  if (WINDOWS_RESERVED_BASENAMES.test(firstSegment)) {
    base = `_${base}`
  }
  // Keep filename bounded so <vault>\files\<2>\<64>\<name> stays safely below legacy MAX_PATH.
  if (ext.length > 24) ext = ext.slice(0, 24)
  const maxBaseLen = Math.max(16, 120 - ext.length)
  if (base.length > maxBaseLen) {
    base = base.slice(0, maxBaseLen).replace(/[. ]+$/g, '')
  }
  clean = `${base}${ext}`
  return clean || 'file.bin'
}

function getCanonicalPath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

export function validateVaultSeparation(
  vaultPath: string,
  sourceRoots: readonly string[],
  backupTargets: readonly string[] = []
): void {
  const canonicalVault = getCanonicalPath(vaultPath)

  for (const root of sourceRoots) {
    const canonicalSource = getCanonicalPath(root)
    if (
      isSameOrDescendantPath(canonicalVault, canonicalSource) ||
      isSameOrDescendantPath(canonicalSource, canonicalVault)
    ) {
      throw new VaultOverlapError(`Vault path "${vaultPath}" overlaps with source root "${root}"`)
    }
  }

  for (const backupTarget of backupTargets) {
    if (!backupTarget) continue
    const canonicalBackup = getCanonicalPath(backupTarget)
    if (
      isSameOrDescendantPath(canonicalVault, canonicalBackup) ||
      isSameOrDescendantPath(canonicalBackup, canonicalVault)
    ) {
      throw new VaultOverlapError(
        `Vault storage "${vaultPath}" must be separate from backup destination "${backupTarget}"`
      )
    }
  }
}

export function cleanupOwnedStagingFiles(vaultPath: string, vaultId?: string): number {
  const stagingDir = join(vaultPath, '.vault-temp')
  if (!existsSync(stagingDir)) return 0

  let cleaned = 0
  try {
    assertPathContainedInVault(vaultPath, stagingDir, 'staging directory')
    const entries = readdirSync(stagingDir)
    for (const entry of entries) {
      const isOwned = vaultId
        ? (entry.startsWith(`pv_staging_${vaultId}_`) ||
            entry.startsWith(`pv_manifest_${vaultId}_`)) &&
          entry.endsWith('.tmp')
        : (entry.startsWith('pv_staging_') ||
            entry.startsWith('pv_manifest_') ||
            entry.startsWith('staging_') ||
            entry.startsWith('manifest_')) &&
          entry.endsWith('.tmp')
      if (isOwned) {
        try {
          const entryPath = join(stagingDir, entry)
          assertPathContainedInVault(vaultPath, entryPath, 'staging file')
          const st = lstatSync(entryPath)
          if (!st.isSymbolicLink() && st.isFile()) {
            unlinkSync(entryPath)
            cleaned++
          }
        } catch {
          // Ignore individual unlinking failure
        }
      }
    }
  } catch {
    // Ignore readdir / containment failure
  }
  return cleaned
}

const VAULT_LINK_CAPABILITY_FALLBACK_CODES = new Set([
  'EXDEV',
  'ENOTSUP',
  'ENOSYS',
  'EPERM',
  'EACCES',
  'EINVAL',
  'EMLINK'
])

interface CapturedFileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeMs: number
}

function captureFileIdentity(filePath: string): CapturedFileIdentity | null {
  try {
    const st = lstatSync(filePath, { bigint: true })
    if (st.isSymbolicLink() || !st.isFile()) {
      return null
    }
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: Number(st.mtimeMs)
    }
  } catch {
    return null
  }
}

function areSameFileIdentity(pathA: string, pathB: string): boolean {
  const idA = captureFileIdentity(pathA)
  const idB = captureFileIdentity(pathB)
  if (!idA || !idB) return false
  if (idA.ino === 0n || idB.ino === 0n) return false
  return idA.dev === idB.dev && idA.ino === idB.ino
}

function matchesCapturedIdentity(filePath: string, expected: CapturedFileIdentity | null): boolean {
  if (!expected) return false
  // Fail closed on filesystems without stable inode numbers (e.g. FAT32/exFAT/SMB):
  // never delete on weak (size, mtime) heuristics that could match a competing file.
  if (expected.ino === 0n) return false
  const current = captureFileIdentity(filePath)
  if (!current || current.ino === 0n) return false
  return current.dev === expected.dev && current.ino === expected.ino
}

function copyFileExclusiveWithOwnedIdentity(
  srcPath: string,
  destPath: string
): { identity: CapturedFileIdentity | null } {
  const destFd = openSync(
    destPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600
  )
  let identity: CapturedFileIdentity | null = null
  let srcFd: number | null = null
  let copySucceeded = false
  try {
    const st = fstatSync(destFd, { bigint: true })
    identity = {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: Number(st.mtimeMs)
    }
    srcFd = openSync(srcPath, 'r')
    const buf = Buffer.allocUnsafe(64 * 1024)
    let offset = 0
    while (true) {
      const bytesRead = readSync(srcFd, buf, 0, buf.length, offset)
      if (bytesRead <= 0) break
      let writtenTotal = 0
      while (writtenTotal < bytesRead) {
        const w = writeSync(destFd, buf, writtenTotal, bytesRead - writtenTotal)
        if (w <= 0) {
          throw new Error(`Zero bytes written to "${destPath}"`)
        }
        writtenTotal += w
      }
      offset += bytesRead
    }
    fsyncSync(destFd)
    const finalSt = fstatSync(destFd, { bigint: true })
    identity = {
      dev: finalSt.dev,
      ino: finalSt.ino,
      size: finalSt.size,
      mtimeMs: Number(finalSt.mtimeMs)
    }
    copySucceeded = true
    return { identity }
  } finally {
    if (srcFd !== null) {
      try {
        closeSync(srcFd)
      } catch {
        // ignore
      }
    }
    try {
      closeSync(destFd)
    } catch {
      // ignore
    }
    if (!copySucceeded && identity && identity.ino !== 0n) {
      if (matchesCapturedIdentity(destPath, identity)) {
        safeUnlink(destPath)
      }
    }
  }
}

function classifyVaultPublishError(err: unknown): { code: string; message: string } {
  const nodeErr = err as NodeJS.ErrnoException | null
  const code = nodeErr?.code
  const msg = err instanceof Error ? err.message : String(err)
  if (err instanceof DestinationCollisionError || code === 'EEXIST') {
    return { code: 'destination_collision', message: msg }
  }
  if (code === 'ENOSPC') {
    return {
      code: 'destination_disk_full',
      message: `Not enough free space in the vault destination: ${msg}`
    }
  }
  if (code === 'EROFS') {
    return {
      code: 'destination_read_only',
      message: `Vault destination is read-only: ${msg}`
    }
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      code: 'destination_access_denied',
      message: `Vault destination permission denied: ${msg}`
    }
  }
  if (code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EINVAL' || code === 'EXDEV') {
    return {
      code: 'destination_unsupported_filesystem',
      message: `Vault destination filesystem does not support guaranteed no-overwrite publication (${code}): ${msg}`
    }
  }
  return { code: 'copy_failed', message: msg }
}

function writeJsonExclusiveFsync(filePath: string, data: unknown): void {
  const bytes = Buffer.from(JSON.stringify(data, null, 2), 'utf-8')
  const fd = openSync(filePath, 'wx')
  try {
    let offset = 0
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset)
      if (written <= 0) {
        throw new Error(`Zero bytes written to "${filePath}"`)
      }
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function isMatchingSelfInProgressMarker(
  markerPath: string,
  vaultId: string,
  importJobId: string,
  sha256: string
): boolean {
  try {
    const st = lstatSync(markerPath)
    if (st.isSymbolicLink() || !st.isFile()) return false
    const parsed = JSON.parse(readFileSync(markerPath, 'utf-8')) as {
      vaultId?: unknown
      jobId?: unknown
      sha256?: unknown
    }
    return (
      parsed.vaultId === vaultId &&
      parsed.jobId === importJobId &&
      typeof parsed.sha256 === 'string' &&
      parsed.sha256.toLowerCase() === sha256.toLowerCase()
    )
  } catch {
    return false
  }
}

function safeUnlink(targetPath: string | null): void {
  if (!targetPath) return
  try {
    if (existsSync(targetPath)) {
      unlinkSync(targetPath)
    }
  } catch {
    // Ignore cleanup errors
  }
}

async function verifyFileIntegrityAtPath(params: {
  readonly vaultPath: string
  readonly filePath: string
  readonly expectedByteSize: number
  readonly expectedSha256: string
  readonly signal?: AbortSignal
  readonly label: string
  readonly sizeMismatchCode: 'destination_collision' | 'destination_hash_mismatch'
}): Promise<
  | { readonly status: 'ok' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'error'; readonly code: string; readonly message: string }
> {
  const { vaultPath, filePath, expectedByteSize, expectedSha256, signal, label, sizeMismatchCode } =
    params

  assertPathContainedInVault(vaultPath, filePath, label)

  const linkStat = lstatSync(filePath)
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    return {
      status: 'error',
      code: 'destination_collision',
      message: `${label} at "${filePath}" is not a regular file`
    }
  }

  if (linkStat.size !== expectedByteSize) {
    return {
      status: 'error',
      code: sizeMismatchCode,
      message: `${label} size (${linkStat.size}) does not match expected (${expectedByteSize})`
    }
  }

  const handle = await open(filePath, 'r')
  const hasher = createHash('sha256')
  try {
    const preStat = await handle.stat()
    if (!preStat.isFile() || preStat.size !== expectedByteSize) {
      return {
        status: 'error',
        code: sizeMismatchCode,
        message: `${label} descriptor size (${preStat.size}) does not match expected (${expectedByteSize})`
      }
    }

    const buf = Buffer.alloc(CHUNK_SIZE)
    let bytesRead = 0
    while ((bytesRead = (await handle.read(buf, 0, CHUNK_SIZE)).bytesRead) > 0) {
      if (signal?.aborted) {
        return { status: 'cancelled' }
      }
      hasher.update(buf.subarray(0, bytesRead))
    }

    const postStat = await handle.stat()
    if (
      postStat.size !== preStat.size ||
      !isTimestampConsistentWithExpectation(postStat.mtimeMs, preStat.mtimeMs)
    ) {
      return {
        status: 'error',
        code: 'destination_hash_mismatch',
        message: `${label} changed on disk during SHA-256 verification`
      }
    }
  } finally {
    await handle.close()
  }

  const actualSha = hasher.digest('hex').toLowerCase()
  if (actualSha !== expectedSha256.toLowerCase()) {
    return {
      status: 'error',
      code: 'destination_hash_mismatch',
      message: `${label} SHA-256 mismatch: expected ${expectedSha256}, found ${actualSha}`
    }
  }

  return { status: 'ok' }
}

export async function copyAndVerifyFileToVault(
  params: CopyFileToVaultParams
): Promise<CopyFileResult> {
  const { vaultPath, vaultId, importJobId, source, signal } = params

  if (signal?.aborted) {
    return { status: 'cancelled' }
  }

  // Path containment & separation verification
  const canonicalVault = getCanonicalPath(vaultPath)
  const canonicalSource = getCanonicalPath(source.originalPath)
  if (isSameOrDescendantPath(canonicalVault, canonicalSource)) {
    return {
      status: 'error',
      code: 'source_inside_vault',
      message: `Source path "${source.originalPath}" cannot be inside the vault destination`
    }
  }

  const prefix = source.expectedSha256.slice(0, 2)
  const destDir = join(vaultPath, 'files', prefix, source.expectedSha256)
  const safeName = sanitizeFileName(source.fileName)
  const destFilePath = join(destDir, safeName)
  const destRelativePath = `files/${prefix}/${source.expectedSha256}/${safeName}`
  const manifestRelPath = getManifestRelativePath(source.expectedSha256)

  assertPathContainedInVault(vaultPath, destDir, 'destination directory')
  assertPathContainedInVault(vaultPath, destFilePath, 'destination file')

  // 1. Open source file strictly in read-only mode
  let sourceHandle
  try {
    sourceHandle = await open(source.originalPath, 'r')
  } catch (err) {
    return {
      status: 'error',
      code: 'source_open_failed',
      message: `Failed to open source file: ${(err as Error).message}`
    }
  }

  let stagingFilePath: string | null = null

  try {
    // 2. Pre-read fstat verification
    const preStat = await sourceHandle.stat()
    if (!preStat.isFile()) {
      return {
        status: 'error',
        code: 'source_not_regular_file',
        message: 'Source path is not a regular file'
      }
    }
    if (preStat.size !== source.expectedByteSize) {
      return {
        status: 'error',
        code: 'source_changed',
        message: `Source size changed: expected ${source.expectedByteSize}, found ${preStat.size}`
      }
    }
    if (
      source.recordedFacts.filesystemMtimeMs !== null &&
      !isTimestampConsistentWithExpectation(preStat.mtimeMs, source.recordedFacts.filesystemMtimeMs)
    ) {
      return {
        status: 'error',
        code: 'source_changed',
        message: `Source modification timestamp changed: expected ${source.recordedFacts.filesystemMtimeMs}, found ${preStat.mtimeMs}`
      }
    }

    // 3. Staging and live source streaming
    const stagingDir = join(vaultPath, '.vault-temp')
    assertPathContainedInVault(vaultPath, stagingDir, 'staging directory')
    mkdirSync(stagingDir, { recursive: true })
    stagingFilePath = join(
      stagingDir,
      `pv_staging_${vaultId}_${importJobId}_${source.fileLocationId}_${randomUUID()}.tmp`
    )
    assertPathContainedInVault(vaultPath, stagingFilePath, 'staging file')

    const stagingHandle = await open(stagingFilePath, 'wx')
    const sourceHasher = createHash('sha256')

    try {
      const buffer = Buffer.alloc(CHUNK_SIZE)
      let bytesRead = 0
      while ((bytesRead = (await sourceHandle.read(buffer, 0, CHUNK_SIZE)).bytesRead) > 0) {
        if (signal?.aborted) {
          await stagingHandle.close()
          try {
            unlinkSync(stagingFilePath)
          } catch {
            // Ignore staging cleanup failure
          }
          return { status: 'cancelled' }
        }
        const chunk = buffer.subarray(0, bytesRead)
        sourceHasher.update(chunk)
        await stagingHandle.write(chunk)
      }
      await stagingHandle.sync()
    } finally {
      await stagingHandle.close()
    }

    // 4. Post-read descriptor & live stat verification on source
    const postStat = await sourceHandle.stat()
    if (
      postStat.size !== preStat.size ||
      !isTimestampConsistentWithExpectation(postStat.mtimeMs, preStat.mtimeMs)
    ) {
      if (stagingFilePath && existsSync(stagingFilePath)) {
        try {
          unlinkSync(stagingFilePath)
        } catch {
          // Ignore cleanup
        }
      }
      return {
        status: 'error',
        code: 'source_file_changed',
        message: 'Source file was modified on disk during copy read'
      }
    }

    try {
      const liveStat = statSync(source.originalPath)
      if (
        liveStat.size !== preStat.size ||
        !isTimestampConsistentWithExpectation(liveStat.mtimeMs, preStat.mtimeMs)
      ) {
        if (stagingFilePath && existsSync(stagingFilePath)) {
          try {
            unlinkSync(stagingFilePath)
          } catch {
            // Ignore cleanup
          }
        }
        return {
          status: 'error',
          code: 'source_file_changed',
          message: 'Source file metadata shifted during copy operation'
        }
      }
    } catch (err) {
      if (stagingFilePath && existsSync(stagingFilePath)) {
        try {
          unlinkSync(stagingFilePath)
        } catch {
          // Ignore cleanup
        }
      }
      return {
        status: 'error',
        code: 'source_disappeared',
        message: `Source file disappeared or became inaccessible: ${(err as Error).message}`
      }
    }

    // 5. Verify source SHA-256 against expected observation
    const computedSourceSha = sourceHasher.digest('hex')
    if (computedSourceSha !== source.expectedSha256) {
      if (stagingFilePath && existsSync(stagingFilePath)) {
        try {
          unlinkSync(stagingFilePath)
        } catch {
          // Ignore cleanup
        }
      }
      return {
        status: 'error',
        code: 'source_mismatch',
        message: `Source SHA-256 digest ${computedSourceSha} did not match expected ${source.expectedSha256}`
      }
    }

    // 6. Handle destination verification, existing-copy reuse, or publication
    const markerPath = join(destDir, `.pv_in_progress_${vaultId}_${importJobId}.json`)
    assertPathContainedInVault(vaultPath, markerPath, 'in-progress marker path')

    let existingManifestRead = null
    try {
      existingManifestRead = readVaultManifestWithHash(vaultPath, source.expectedSha256)
    } catch (err) {
      if (stagingFilePath && existsSync(stagingFilePath)) {
        try {
          unlinkSync(stagingFilePath)
        } catch {
          // Ignore
        }
      }
      return {
        status: 'error',
        code: 'destination_collision',
        message: `Destination file exists but manifest is corrupted: ${(err as Error).message}`
      }
    }
    const existingManagedManifest = existingManifestRead?.manifest ?? null

    // Path A: Existing valid manifest for this vault -> reuse existing managed copy
    if (existingManagedManifest && existingManifestRead) {
      if (existingManagedManifest.vaultId !== vaultId) {
        safeUnlink(stagingFilePath)
        stagingFilePath = null
        return {
          status: 'error',
          code: 'destination_collision',
          message: `Destination file is managed by a different vault (${existingManagedManifest.vaultId})`
        }
      }

      const manifestAbsPath = getManifestAbsolutePath(vaultPath, source.expectedSha256)
      const expectedExistingManifestSha256 = existingManifestRead.rawSha256

      const existingCopyPath = join(vaultPath, existingManagedManifest.managedCopy.relativePath)
      assertPathContainedInVault(vaultPath, existingCopyPath, 'managed copy path')
      if (!existsSync(existingCopyPath)) {
        safeUnlink(stagingFilePath)
        stagingFilePath = null
        return {
          status: 'error',
          code: 'destination_collision',
          message: `Manifest exists but managed copy is missing at "${existingCopyPath}"`
        }
      }

      // Independently verify existing destination file (regular file, containment, size, SHA-256, stability)
      const existingCheck = await verifyFileIntegrityAtPath({
        vaultPath,
        filePath: existingCopyPath,
        expectedByteSize: source.expectedByteSize,
        expectedSha256: source.expectedSha256,
        signal,
        label: 'Existing destination file',
        sizeMismatchCode: 'destination_collision'
      })
      if (existingCheck.status !== 'ok') {
        safeUnlink(stagingFilePath)
        stagingFilePath = null
        if (existingCheck.status === 'cancelled') {
          return { status: 'cancelled' }
        }
        return {
          status: 'error',
          code: existingCheck.code,
          message: existingCheck.message
        }
      }

      // Staging file not needed because existing copy is identical and verified
      safeUnlink(stagingFilePath)
      stagingFilePath = null

      // Update portable manifest with new source provenance (guarded against concurrent manifest change)
      const sourceEntry: VaultManifestSourceEntry = {
        fileLocationId: source.fileLocationId,
        originalPath: source.originalPath,
        fileName: source.fileName,
        extension: source.extension,
        category: source.category,
        recordedFacts: {
          byteSize: source.recordedFacts.byteSize,
          filesystemBirthtimeMs: source.recordedFacts.filesystemBirthtimeMs,
          filesystemMtimeMs: source.recordedFacts.filesystemMtimeMs,
          firstDiscoveredAtMs: source.recordedFacts.firstDiscoveredAtMs,
          lastSeenAtMs: source.recordedFacts.lastSeenAtMs,
          discoveryObservationId: source.discoveryObservationId,
          hashObservationId: source.recordedFacts.hashObservationId,
          hashVerifiedAtMs: source.recordedFacts.hashVerifiedAtMs
        },
        inferredMetadata: {
          inferredCaptureTimeMs: source.inferredMetadata.inferredCaptureTimeMs
        },
        reviewDecisions: {
          isPreferred: source.reviewDecisions.isPreferred,
          duplicateReviewStatus: source.reviewDecisions.duplicateReviewStatus
        },
        importResult: {
          importJobId,
          importedAtMs: Date.now(),
          verifiedSourceSha256: source.expectedSha256,
          verifiedSourceByteSize: source.expectedByteSize,
          sourceStability: {
            preCopyMtimeMs: preStat.mtimeMs,
            postCopyMtimeMs: postStat.mtimeMs,
            preCopyByteSize: preStat.size,
            postCopyByteSize: postStat.size
          }
        }
      }

      const updatedManifest = mergeManifestSources(
        existingManagedManifest,
        sourceEntry,
        existingManagedManifest.managedCopy,
        vaultId,
        source.expectedSha256,
        source.expectedByteSize
      )
      try {
        await params.publishOps?.beforeManifestPublish?.(manifestAbsPath)
        writeVaultManifest(vaultPath, updatedManifest, importJobId, {
          allowOverwrite: true,
          expectedExistingSha256: expectedExistingManifestSha256,
          publishOps: params.publishOps?.manifestPublishOps
        })
      } catch (manifestErr) {
        const classified = classifyVaultPublishError(manifestErr)
        return {
          status: 'error',
          code: classified.code,
          message: classified.message
        }
      }

      return {
        status: 'success',
        sha256: source.expectedSha256,
        byteSize: source.expectedByteSize,
        relativePath: existingManagedManifest.managedCopy.relativePath,
        manifestRelativePath: manifestRelPath,
        reusedExistingCopy: true
      }
    }

    // Path B: Interrupted job recovery using in-progress publication marker
    let hasSelfDanglingMarker = false
    if (existsSync(markerPath)) {
      try {
        assertPathContainedInVault(vaultPath, markerPath, 'in-progress marker path')
        const markerStat = lstatSync(markerPath)
        if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
          safeUnlink(stagingFilePath)
          stagingFilePath = null
          return {
            status: 'error',
            code: 'destination_collision',
            message: `In-progress marker path "${markerPath}" is not a regular file`
          }
        }
        const markerRaw = readFileSync(markerPath, 'utf-8')
        const marker = JSON.parse(markerRaw)
        if (
          marker.vaultId === vaultId &&
          marker.jobId === importJobId &&
          typeof marker.sha256 === 'string' &&
          marker.sha256.toLowerCase() === source.expectedSha256.toLowerCase()
        ) {
          const publishedName =
            typeof marker.fileName === 'string' && marker.fileName.length > 0
              ? sanitizeFileName(marker.fileName)
              : safeName
          const publishedPath = join(destDir, publishedName)
          assertPathContainedInVault(vaultPath, publishedPath, 'recovered published copy')

          if (!existsSync(publishedPath)) {
            hasSelfDanglingMarker = true
          } else {
            const recoveredVerify = await verifyFileIntegrityAtPath({
              vaultPath,
              filePath: publishedPath,
              expectedByteSize: source.expectedByteSize,
              expectedSha256: source.expectedSha256,
              signal,
              label: 'Recovered published destination file',
              sizeMismatchCode: 'destination_collision'
            })
            if (recoveredVerify.status === 'cancelled') {
              safeUnlink(stagingFilePath)
              stagingFilePath = null
              return { status: 'cancelled' }
            }
            if (recoveredVerify.status === 'ok') {
              safeUnlink(stagingFilePath)
              stagingFilePath = null

              const publishedRelativePath = `files/${prefix}/${source.expectedSha256}/${publishedName}`
              const managedCopy: VaultManifestManagedCopy = {
                relativePath: publishedRelativePath,
                fileName: publishedName,
                publishedAtMs: marker.publishedAtMs || Date.now(),
                verifiedSha256: source.expectedSha256,
                verifiedByteSize: source.expectedByteSize
              }

              const sourceEntry: VaultManifestSourceEntry = {
                fileLocationId: source.fileLocationId,
                originalPath: source.originalPath,
                fileName: source.fileName,
                extension: source.extension,
                category: source.category,
                recordedFacts: {
                  byteSize: source.recordedFacts.byteSize,
                  filesystemBirthtimeMs: source.recordedFacts.filesystemBirthtimeMs,
                  filesystemMtimeMs: source.recordedFacts.filesystemMtimeMs,
                  firstDiscoveredAtMs: source.recordedFacts.firstDiscoveredAtMs,
                  lastSeenAtMs: source.recordedFacts.lastSeenAtMs,
                  discoveryObservationId: source.discoveryObservationId,
                  hashObservationId: source.recordedFacts.hashObservationId,
                  hashVerifiedAtMs: source.recordedFacts.hashVerifiedAtMs
                },
                inferredMetadata: {
                  inferredCaptureTimeMs: source.inferredMetadata.inferredCaptureTimeMs
                },
                reviewDecisions: {
                  isPreferred: source.reviewDecisions.isPreferred,
                  duplicateReviewStatus: source.reviewDecisions.duplicateReviewStatus
                },
                importResult: {
                  importJobId,
                  importedAtMs: Date.now(),
                  verifiedSourceSha256: source.expectedSha256,
                  verifiedSourceByteSize: source.expectedByteSize,
                  sourceStability: {
                    preCopyMtimeMs: preStat.mtimeMs,
                    postCopyMtimeMs: postStat.mtimeMs,
                    preCopyByteSize: preStat.size,
                    postCopyByteSize: postStat.size
                  }
                }
              }

              const newManifest = mergeManifestSources(
                null,
                sourceEntry,
                managedCopy,
                vaultId,
                source.expectedSha256,
                source.expectedByteSize
              )
              const manifestAbsPath = getManifestAbsolutePath(vaultPath, source.expectedSha256)
              try {
                await params.publishOps?.beforeManifestPublish?.(manifestAbsPath)
                writeVaultManifest(vaultPath, newManifest, importJobId, {
                  allowOverwrite: false,
                  publishOps: params.publishOps?.manifestPublishOps
                })
              } catch (manifestErr) {
                const classified = classifyVaultPublishError(manifestErr)
                return {
                  status: 'error',
                  code: classified.code,
                  message: classified.message
                }
              }
              safeUnlink(markerPath)

              return {
                status: 'success',
                sha256: source.expectedSha256,
                byteSize: source.expectedByteSize,
                relativePath: publishedRelativePath,
                manifestRelativePath: manifestRelPath,
                reusedExistingCopy: false
              }
            }
          }
        } else {
          // Competing marker owned by another vault or job!
          safeUnlink(stagingFilePath)
          stagingFilePath = null
          return {
            status: 'error',
            code: 'destination_collision',
            message: `Destination directory "${destDir}" is locked by a different import marker`
          }
        }
      } catch (markerErr) {
        if (markerErr instanceof Error && markerErr.message.includes('containment')) {
          safeUnlink(stagingFilePath)
          stagingFilePath = null
          return {
            status: 'error',
            code: 'destination_collision',
            message: markerErr.message
          }
        }
        // Invalid marker: refuse to overwrite unknown marker
        safeUnlink(stagingFilePath)
        stagingFilePath = null
        return {
          status: 'error',
          code: 'destination_collision',
          message: `Destination directory "${destDir}" contains an unreadable or competing marker`
        }
      }
    }

    // Path C: Reject unmanaged files and competing markers in destination directory
    const selfMarkerName = basename(markerPath)
    if (existsSync(destDir)) {
      const existingEntries = readdirSync(destDir).filter(
        (e) => !(hasSelfDanglingMarker && e === selfMarkerName)
      )
      if (existingEntries.length > 0 || existsSync(destFilePath)) {
        safeUnlink(stagingFilePath)
        stagingFilePath = null
        return {
          status: 'error',
          code: 'destination_collision',
          message: `Destination directory "${destDir}" contains unmanaged files or competing markers without valid workflow ownership`
        }
      }
    }

    if (!stagingFilePath) {
      return {
        status: 'error',
        code: 'staging_missing',
        message: 'Internal error: staging file was not created'
      }
    }

    // 7. Independently verify destination staging file before publishing
    const verifyStagingHandle = await open(stagingFilePath, 'r')
    const verifyHasher = createHash('sha256')
    let abortedDuringVerify = false
    try {
      const verifyBuf = Buffer.alloc(CHUNK_SIZE)
      let verifyRead = 0
      while (
        (verifyRead = (await verifyStagingHandle.read(verifyBuf, 0, CHUNK_SIZE)).bytesRead) > 0
      ) {
        if (signal?.aborted) {
          abortedDuringVerify = true
          break
        }
        verifyHasher.update(verifyBuf.subarray(0, verifyRead))
      }
    } finally {
      await verifyStagingHandle.close()
    }

    if (abortedDuringVerify) {
      safeUnlink(stagingFilePath)
      stagingFilePath = null
      return { status: 'cancelled' }
    }

    const stagingSha = verifyHasher.digest('hex').toLowerCase()
    if (stagingSha !== source.expectedSha256.toLowerCase()) {
      safeUnlink(stagingFilePath)
      stagingFilePath = null
      return {
        status: 'error',
        code: 'destination_hash_mismatch',
        message: `Staged destination SHA-256 digest ${stagingSha} did not match expected ${source.expectedSha256}`
      }
    }

    // 8. Publish staging file to destination with strict filesystem-enforced no-overwrite policy
    mkdirSync(destDir, { recursive: true })
    assertPathContainedInVault(vaultPath, destDir, 'destination directory')
    assertPathContainedInVault(vaultPath, destFilePath, 'destination file')
    assertPathContainedInVault(vaultPath, markerPath, 'in-progress marker path')

    // Re-check directory right before writing marker (competing manifests/files/markers)
    const dirEntriesBeforeMarker = readdirSync(destDir).filter(
      (e) => !(hasSelfDanglingMarker && e === selfMarkerName)
    )
    if (dirEntriesBeforeMarker.length > 0 || existsSync(destFilePath)) {
      safeUnlink(stagingFilePath)
      stagingFilePath = null
      return {
        status: 'error',
        code: 'destination_collision',
        message: `Destination directory "${destDir}" changed concurrently before publication`
      }
    }

    // Write in-progress marker exclusively (never overwrite a competing marker)
    const markerData = {
      vaultId,
      jobId: importJobId,
      sha256: source.expectedSha256,
      byteSize: source.expectedByteSize,
      fileName: safeName,
      publishedAtMs: Date.now()
    }
    let createdOrOwnedMarker = false
    if (!hasSelfDanglingMarker) {
      try {
        writeJsonExclusiveFsync(markerPath, markerData)
        createdOrOwnedMarker = true
      } catch (markerWriteErr) {
        safeUnlink(stagingFilePath)
        stagingFilePath = null
        const classified = classifyVaultPublishError(markerWriteErr)
        return {
          status: 'error',
          code: classified.code,
          message: classified.message
        }
      }
    } else if (
      isMatchingSelfInProgressMarker(markerPath, vaultId, importJobId, source.expectedSha256)
    ) {
      createdOrOwnedMarker = true
    } else {
      safeUnlink(stagingFilePath)
      stagingFilePath = null
      return {
        status: 'error',
        code: 'destination_collision',
        message: `In-progress marker "${markerPath}" changed concurrently`
      }
    }

    const cleanupOwnedMarker = (): void => {
      if (
        createdOrOwnedMarker &&
        isMatchingSelfInProgressMarker(markerPath, vaultId, importJobId, source.expectedSha256)
      ) {
        safeUnlink(markerPath)
      }
    }

    await params.publishOps?.beforePublish?.(destFilePath)

    if (signal?.aborted) {
      cleanupOwnedMarker()
      safeUnlink(stagingFilePath)
      stagingFilePath = null
      return { status: 'cancelled' }
    }

    const currentStaging = stagingFilePath
    const linkFn = params.publishOps?.linkSync ?? linkSync
    const copyFileFn = params.publishOps?.copyFileSync ?? copyFileSync
    let publishedMethod: 'hardlink' | 'exclusive_copy' | null = null
    let publishedIdentity: CapturedFileIdentity | null = null

    // NEVER use renameSync for vault payload publication: renameSync overwrites existing files on Windows and POSIX!
    try {
      linkFn(currentStaging, destFilePath)
      publishedMethod = 'hardlink'
    } catch (linkErr) {
      const linkCode = (linkErr as NodeJS.ErrnoException | null)?.code
      if (linkCode === 'EEXIST') {
        cleanupOwnedMarker()
        safeUnlink(currentStaging)
        stagingFilePath = null
        return {
          status: 'error',
          code: 'destination_collision',
          message: `Destination file "${destFilePath}" already exists; left unchanged.`
        }
      }
      if (!linkCode || !VAULT_LINK_CAPABILITY_FALLBACK_CODES.has(linkCode)) {
        cleanupOwnedMarker()
        safeUnlink(currentStaging)
        stagingFilePath = null
        const classified = classifyVaultPublishError(linkErr)
        return {
          status: 'error',
          code: classified.code,
          message: classified.message
        }
      }

      // Filesystem denied or does not support hard links: fall back strictly to O_EXCL + fstatSync
      // while the descriptor is open (or injected copyFileSync hook in tests).
      if (lstatSync(destFilePath, { throwIfNoEntry: false })) {
        cleanupOwnedMarker()
        safeUnlink(currentStaging)
        stagingFilePath = null
        return {
          status: 'error',
          code: 'destination_collision',
          message: `Destination file "${destFilePath}" already exists; left unchanged.`
        }
      }

      try {
        if (params.publishOps?.copyFileSync) {
          copyFileFn(currentStaging, destFilePath, constants.COPYFILE_EXCL)
          publishedMethod = 'exclusive_copy'
          publishedIdentity = captureFileIdentity(destFilePath)
        } else {
          const copied = copyFileExclusiveWithOwnedIdentity(currentStaging, destFilePath)
          publishedMethod = 'exclusive_copy'
          publishedIdentity = copied.identity
        }
      } catch (publishErr) {
        cleanupOwnedMarker()
        safeUnlink(currentStaging)
        stagingFilePath = null
        const classified = classifyVaultPublishError(publishErr)
        return {
          status: 'error',
          code: classified.code,
          message: classified.message
        }
      }
    }

    // Helper proving destFilePath is STILL the exact file this invocation exclusively created.
    const isDestPositivelyOwnedByUs = (): boolean => {
      if (publishedMethod === 'hardlink') {
        return areSameFileIdentity(currentStaging, destFilePath)
      }
      if (publishedMethod === 'exclusive_copy') {
        return matchesCapturedIdentity(destFilePath, publishedIdentity)
      }
      return false
    }

    await params.publishOps?.beforeFinalVerify?.(destFilePath)

    // Verify ownership BEFORE deleting on failure so a competing replacement is NEVER deleted.
    // On filesystems without stable inode numbers (exclusive_copy with ino === 0n), skip the early
    // collision rejection so valid imports still proceed to SHA-256 verification; isDestPositivelyOwnedByUs()
    // stays false so destructive cleanup can NEVER unlink an unproven file.
    const hasStableOwnershipProof =
      publishedMethod === 'hardlink' || (publishedIdentity !== null && publishedIdentity.ino !== 0n)
    if (hasStableOwnershipProof && !isDestPositivelyOwnedByUs()) {
      cleanupOwnedMarker()
      safeUnlink(currentStaging)
      stagingFilePath = null
      return {
        status: 'error',
        code: 'destination_collision',
        message: `Destination file "${destFilePath}" was modified or replaced concurrently; left unchanged.`
      }
    }

    // Verify the final published destination file at rest before recording manifest or success
    const finalVerification = await verifyFileIntegrityAtPath({
      vaultPath,
      filePath: destFilePath,
      expectedByteSize: source.expectedByteSize,
      expectedSha256: source.expectedSha256,
      signal,
      label: 'Published destination file',
      sizeMismatchCode: 'destination_hash_mismatch'
    })

    if (finalVerification.status !== 'ok') {
      if (isDestPositivelyOwnedByUs()) {
        safeUnlink(destFilePath)
      }
      cleanupOwnedMarker()
      safeUnlink(currentStaging)
      stagingFilePath = null
      if (finalVerification.status === 'cancelled') {
        return { status: 'cancelled' }
      }
      return {
        status: 'error',
        code: finalVerification.code,
        message: finalVerification.message
      }
    }

    // 9. Write portable metadata manifest strictly without overwrite BEFORE removing staging
    // (keeping currentStaging alive preserves kernel inode ownership proof until manifest succeeds).
    const sourceEntry: VaultManifestSourceEntry = {
      fileLocationId: source.fileLocationId,
      originalPath: source.originalPath,
      fileName: source.fileName,
      extension: source.extension,
      category: source.category,
      recordedFacts: {
        byteSize: source.recordedFacts.byteSize,
        filesystemBirthtimeMs: source.recordedFacts.filesystemBirthtimeMs,
        filesystemMtimeMs: source.recordedFacts.filesystemMtimeMs,
        firstDiscoveredAtMs: source.recordedFacts.firstDiscoveredAtMs,
        lastSeenAtMs: source.recordedFacts.lastSeenAtMs,
        discoveryObservationId: source.discoveryObservationId,
        hashObservationId: source.recordedFacts.hashObservationId,
        hashVerifiedAtMs: source.recordedFacts.hashVerifiedAtMs
      },
      inferredMetadata: {
        inferredCaptureTimeMs: source.inferredMetadata.inferredCaptureTimeMs
      },
      reviewDecisions: {
        isPreferred: source.reviewDecisions.isPreferred,
        duplicateReviewStatus: source.reviewDecisions.duplicateReviewStatus
      },
      importResult: {
        importJobId,
        importedAtMs: Date.now(),
        verifiedSourceSha256: source.expectedSha256,
        verifiedSourceByteSize: source.expectedByteSize,
        sourceStability: {
          preCopyMtimeMs: preStat.mtimeMs,
          postCopyMtimeMs: postStat.mtimeMs,
          preCopyByteSize: preStat.size,
          postCopyByteSize: postStat.size
        }
      }
    }

    const managedCopy: VaultManifestManagedCopy = {
      relativePath: destRelativePath,
      fileName: safeName,
      publishedAtMs: Date.now(),
      verifiedSha256: source.expectedSha256,
      verifiedByteSize: source.expectedByteSize
    }

    const updatedManifest = mergeManifestSources(
      null,
      sourceEntry,
      managedCopy,
      vaultId,
      source.expectedSha256,
      source.expectedByteSize
    )
    const manifestAbsPath = getManifestAbsolutePath(vaultPath, source.expectedSha256)
    try {
      await params.publishOps?.beforeManifestPublish?.(manifestAbsPath)
      writeVaultManifest(vaultPath, updatedManifest, importJobId, {
        allowOverwrite: false,
        publishOps: params.publishOps?.manifestPublishOps
      })
    } catch (manifestErr) {
      if (isDestPositivelyOwnedByUs()) {
        safeUnlink(destFilePath)
      }
      cleanupOwnedMarker()
      safeUnlink(currentStaging)
      stagingFilePath = null
      const classified = classifyVaultPublishError(manifestErr)
      return {
        status: 'error',
        code: classified.code,
        message: classified.message
      }
    }

    // Both hardlink and exclusive_copy leave currentStaging on disk until we unlink it here.
    safeUnlink(currentStaging)
    stagingFilePath = null
    cleanupOwnedMarker()

    return {
      status: 'success',
      sha256: source.expectedSha256,
      byteSize: source.expectedByteSize,
      relativePath: destRelativePath,
      manifestRelativePath: manifestRelPath,
      reusedExistingCopy: false
    }
  } catch (err) {
    if (stagingFilePath && existsSync(stagingFilePath)) {
      try {
        unlinkSync(stagingFilePath)
      } catch {
        // Ignore staging cleanup error
      }
    }
    return {
      status: 'error',
      code: 'copy_failed',
      message: (err as Error).message || String(err)
    }
  } finally {
    try {
      await sourceHandle.close()
    } catch {
      // Ignore handle close error
    }
  }
}
