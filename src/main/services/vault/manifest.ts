/**
 * Personal Vault — Portable Metadata Manifest Management (Stage 4)
 */

import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type {
  VaultManifest,
  VaultManifestManagedCopy,
  VaultManifestPublishOps,
  VaultManifestSourceEntry
} from './types'
import { DestinationCollisionError, VaultManifestCorruptedError } from './errors'
import { assertPathContainedInVault } from './containment'
import { VaultManifestSchema } from './manifest-schema'

const MANIFEST_LINK_FALLBACK_CODES = new Set([
  'EXDEV',
  'ENOTSUP',
  'ENOSYS',
  'EPERM',
  'EACCES',
  'EINVAL',
  'EMLINK'
])

export interface WriteVaultManifestOptions {
  readonly allowOverwrite?: boolean
  readonly expectedExistingSha256?: string
  readonly publishOps?: VaultManifestPublishOps
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function writeBufferSyncExclusiveFsync(targetPath: string, data: Buffer): void {
  const fd = openSync(targetPath, 'wx')
  try {
    let offset = 0
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset)
      if (written <= 0) {
        throw new Error(`Zero bytes written to "${targetPath}"`)
      }
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function copyFileExclusiveFsync(
  srcPath: string,
  targetPath: string,
  openFn: typeof openSync,
  writeFn: typeof writeSync,
  fsyncFn: typeof fsyncSync,
  closeFn: typeof closeSync
): void {
  const srcBytes = readFileSync(srcPath)
  const destFd = openFn(
    targetPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600
  )
  let destIdentity: { dev: bigint; ino: bigint } | null = null
  let copyDone = false
  try {
    const st = fstatSync(destFd, { bigint: true })
    if (st.ino !== 0n) {
      destIdentity = { dev: st.dev, ino: st.ino }
    }
    let offset = 0
    while (offset < srcBytes.length) {
      const written = writeFn(destFd, srcBytes, offset, srcBytes.length - offset)
      if (written <= 0) {
        throw new Error(`Zero bytes written to "${targetPath}"`)
      }
      offset += written
    }
    fsyncFn(destFd)
    copyDone = true
  } finally {
    try {
      closeFn(destFd)
    } catch {
      // ignore close error so original error and partial cleanup proceed
    }
    if (!copyDone && destIdentity) {
      try {
        const cur = lstatSync(targetPath, { bigint: true })
        if (
          !cur.isSymbolicLink() &&
          cur.isFile() &&
          cur.dev === destIdentity.dev &&
          cur.ino === destIdentity.ino
        ) {
          unlinkSync(targetPath)
        }
      } catch {
        // ignore partial cleanup failure
      }
    }
  }
}

export function getManifestRelativePath(sha256: string): string {
  const prefix = sha256.slice(0, 2)
  return `files/${prefix}/${sha256}/manifest.json`
}

export function getManifestAbsolutePath(vaultPath: string, sha256: string): string {
  const prefix = sha256.slice(0, 2)
  return join(vaultPath, 'files', prefix, sha256, 'manifest.json')
}

export interface VaultManifestReadWithHash {
  readonly manifest: VaultManifest
  readonly rawSha256: string
}

export function readVaultManifestWithHash(
  vaultPath: string,
  sha256: string
): VaultManifestReadWithHash | null {
  const filePath = getManifestAbsolutePath(vaultPath, sha256)
  assertPathContainedInVault(vaultPath, filePath, 'manifest path')

  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (!st) {
    return null
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VaultManifestCorruptedError(
      filePath,
      'Manifest path is not a regular file (symlink or directory)'
    )
  }
  let rawBuf: Buffer
  try {
    rawBuf = readFileSync(filePath)
  } catch (err) {
    throw new VaultManifestCorruptedError(
      filePath,
      `Failed to read manifest file: ${(err as Error).message}`
    )
  }
  const rawSha256 = sha256Hex(rawBuf)
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBuf.toString('utf-8'))
  } catch (err) {
    throw new VaultManifestCorruptedError(
      filePath,
      `Manifest is not valid JSON: ${(err as Error).message}`
    )
  }

  const validation = VaultManifestSchema.safeParse(parsed)
  if (!validation.success) {
    throw new VaultManifestCorruptedError(
      filePath,
      `Manifest content failed strict schema validation: ${validation.error.message}`
    )
  }

  if (validation.data.sha256.toLowerCase() !== sha256.toLowerCase()) {
    throw new VaultManifestCorruptedError(
      filePath,
      `Manifest sha256 "${validation.data.sha256}" does not match path sha256 "${sha256}"`
    )
  }

  return {
    manifest: validation.data as unknown as VaultManifest,
    rawSha256
  }
}

export function readVaultManifest(vaultPath: string, sha256: string): VaultManifest | null {
  return readVaultManifestWithHash(vaultPath, sha256)?.manifest ?? null
}

export function writeVaultManifest(
  vaultPath: string,
  manifest: VaultManifest,
  jobId?: string,
  options?: WriteVaultManifestOptions
): void {
  // 1. Strict schema validation before writing to disk
  const validated = VaultManifestSchema.parse(manifest)

  const targetPath = getManifestAbsolutePath(vaultPath, validated.sha256)
  assertPathContainedInVault(vaultPath, targetPath, 'manifest target path')

  const targetDir = dirname(targetPath)
  mkdirSync(targetDir, { recursive: true })

  const stagingDir = join(vaultPath, '.vault-temp')
  assertPathContainedInVault(vaultPath, stagingDir, 'manifest staging directory')
  mkdirSync(stagingDir, { recursive: true })

  const jobPrefix = jobId ? `job_${jobId}_` : ''
  const tempPath = join(
    stagingDir,
    `pv_manifest_${validated.vaultId}_${jobPrefix}${validated.sha256}_${randomUUID()}.tmp`
  )
  assertPathContainedInVault(vaultPath, tempPath, 'manifest staging file')

  const jsonBytes = Buffer.from(JSON.stringify(validated, null, 2), 'utf-8')
  writeBufferSyncExclusiveFsync(tempPath, jsonBytes)

  const linkFn = options?.publishOps?.linkSync ?? linkSync
  const copyFileFn = options?.publishOps?.copyFileSync ?? copyFileSync
  const renameFn = options?.publishOps?.renameSync ?? renameSync

  try {
    options?.publishOps?.beforePublish?.(targetPath)
    assertPathContainedInVault(vaultPath, targetPath, 'manifest target path')

    if (options?.allowOverwrite === false) {
      // Strictly non-overwriting exclusive publication for newly created manifests.
      let publishedViaLink = false
      try {
        linkFn(tempPath, targetPath)
        publishedViaLink = true
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException | null)?.code
        if (code === 'EEXIST') {
          throw new DestinationCollisionError(targetPath)
        }
        if (!code || !MANIFEST_LINK_FALLBACK_CODES.has(code)) {
          throw linkErr
        }
      }

      if (!publishedViaLink) {
        if (lstatSync(targetPath, { throwIfNoEntry: false })) {
          throw new DestinationCollisionError(targetPath)
        }
        try {
          if (options?.publishOps?.copyFileSync) {
            copyFileFn(tempPath, targetPath, fsConstants.COPYFILE_EXCL)
          } else {
            copyFileExclusiveFsync(tempPath, targetPath, openSync, writeSync, fsyncSync, closeSync)
          }
        } catch (copyErr) {
          const code = (copyErr as NodeJS.ErrnoException | null)?.code
          if (code === 'EEXIST') {
            throw new DestinationCollisionError(targetPath)
          }
          throw copyErr
        }
      }

      try {
        unlinkSync(tempPath)
      } catch {
        // Best-effort removal of our own staging temp file after successful link/copy.
      }
      return
    }

    // Controlled update path (e.g. duplicate provenance merge or legacy 3-arg direct callers).
    if (options?.expectedExistingSha256) {
      let existingBytes: Buffer
      try {
        const st = lstatSync(targetPath)
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new DestinationCollisionError(targetPath)
        }
        existingBytes = readFileSync(targetPath)
      } catch (readErr) {
        if (readErr instanceof DestinationCollisionError) throw readErr
        throw new DestinationCollisionError(targetPath)
      }
      if (sha256Hex(existingBytes).toLowerCase() !== options.expectedExistingSha256.toLowerCase()) {
        throw new DestinationCollisionError(targetPath)
      }
    }

    renameFn(tempPath, targetPath)
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // Ignore cleanup error
    }
    throw err
  }
}

export function mergeManifestSources(
  existingManifest: VaultManifest | null,
  newSource: VaultManifestSourceEntry,
  fallbackManagedCopy: VaultManifestManagedCopy,
  vaultId: string,
  sha256: string,
  byteSize: number
): VaultManifest {
  if (!existingManifest) {
    return {
      formatVersion: 1,
      vaultId,
      sha256,
      byteSize,
      managedCopy: fallbackManagedCopy,
      sources: [newSource]
    }
  }

  // Preserve prior observations/import results during repeated imports without unbounded duplication of identical entries.
  // Match on exact provenance: fileLocationId AND discoveryObservationId AND hashObservationId
  const existingSources = [...existingManifest.sources]
  const matchIndex = existingSources.findIndex(
    (s) =>
      s.fileLocationId === newSource.fileLocationId &&
      s.recordedFacts.discoveryObservationId === newSource.recordedFacts.discoveryObservationId &&
      s.recordedFacts.hashObservationId === newSource.recordedFacts.hashObservationId
  )

  if (matchIndex >= 0) {
    existingSources[matchIndex] = newSource
  } else {
    existingSources.push(newSource)
  }

  return {
    ...existingManifest,
    sources: existingSources
  }
}
