import { SEMANTIC_EMBEDDING_DIMENSIONS, SEMANTIC_EMBEDDING_BYTE_LENGTH } from './manifest'

const NORM_TOLERANCE = 1e-2

export function normalizeEmbeddingVector(
  raw: Float32Array | readonly number[],
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): Float32Array {
  if (raw.length !== expectedDimensions) {
    throw new Error(
      `Invalid embedding vector dimensions: expected ${expectedDimensions}, got ${raw.length}`
    )
  }

  let sumSq = 0
  for (let i = 0; i < expectedDimensions; i++) {
    const val = raw[i]
    if (val === undefined || !Number.isFinite(val)) {
      throw new Error(`Invalid non-finite value at index ${i}: ${val}`)
    }
    sumSq += val * val
  }

  const norm = Math.sqrt(sumSq)
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    throw new Error('Cannot normalize zero or degenerate embedding vector')
  }

  const normalized = new Float32Array(expectedDimensions)
  for (let i = 0; i < expectedDimensions; i++) {
    normalized[i] = (raw[i] ?? 0) / norm
  }
  return normalized
}

export function validateEmbeddingVector(
  vector: Float32Array,
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): void {
  if (!(vector instanceof Float32Array)) {
    throw new Error('Embedding vector must be a Float32Array')
  }
  if (vector.length !== expectedDimensions) {
    throw new Error(
      `Invalid embedding vector dimension: expected ${expectedDimensions}, got ${vector.length}`
    )
  }

  let sumSq = 0
  for (let i = 0; i < expectedDimensions; i++) {
    const v = vector[i]
    if (v === undefined || !Number.isFinite(v)) {
      throw new Error(`Embedding vector contains non-finite value at index ${i}`)
    }
    sumSq += v * v
  }

  const norm = Math.sqrt(sumSq)
  if (Math.abs(norm - 1.0) > NORM_TOLERANCE) {
    throw new Error(
      `Embedding vector is not unit-normalized: L2 norm is ${norm.toFixed(6)} (expected ~1.0)`
    )
  }
}

export function validateAndSerializeEmbeddingVector(
  vector: Float32Array,
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): Buffer {
  validateEmbeddingVector(vector, expectedDimensions)
  const expectedByteLength = expectedDimensions * 4
  const buf = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
  if (buf.byteLength !== expectedByteLength) {
    throw new Error(
      `Serialized embedding blob byte length mismatch: expected ${expectedByteLength}, got ${buf.byteLength}`
    )
  }
  // Return an independent Buffer copy so mutations to the underlying ArrayBuffer cannot corrupt it
  return Buffer.from(buf)
}

export function tryDeserializeEmbeddingVector(
  blob: unknown,
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): Float32Array | null {
  if (!blob || !(blob instanceof Uint8Array || Buffer.isBuffer(blob))) {
    return null
  }

  const expectedByteLength =
    expectedDimensions === SEMANTIC_EMBEDDING_DIMENSIONS
      ? SEMANTIC_EMBEDDING_BYTE_LENGTH
      : expectedDimensions * 4

  if (blob.byteLength !== expectedByteLength) {
    return null
  }

  try {
    const copy = new Uint8Array(blob.byteLength)
    copy.set(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength))
    const vector = new Float32Array(copy.buffer, copy.byteOffset, expectedDimensions)

    let sumSq = 0
    for (let i = 0; i < expectedDimensions; i++) {
      const v = vector[i]
      if (v === undefined || !Number.isFinite(v)) {
        return null
      }
      sumSq += v * v
    }

    const norm = Math.sqrt(sumSq)
    if (!Number.isFinite(norm) || norm <= 1e-12) {
      return null
    }

    if (Math.abs(norm - 1.0) > NORM_TOLERANCE) {
      return null
    }

    return vector
  } catch {
    return null
  }
}

/**
 * Checks whether an existing Float32Array embedding vector contains only finite values
 * and is approximately unit-normalized (L2 norm ~= 1.0) without allocating a copy.
 */
export function isValidUnitEmbeddingVector(
  vector: Float32Array,
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): boolean {
  if (vector.length !== expectedDimensions) {
    return false
  }
  let sumSq = 0
  for (let i = 0; i < expectedDimensions; i++) {
    const v = vector[i]!
    if (!Number.isFinite(v)) {
      return false
    }
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  return Number.isFinite(norm) && norm > 1e-12 && Math.abs(norm - 1.0) <= NORM_TOLERANCE
}

/**
 * Returns a zero-copy Float32Array view over an embedding blob when `byteOffset % 4 === 0`
 * and byte length matches `expectedDimensions * 4`. Falls back to an aligned copy only
 * when the underlying buffer slice is unaligned.
 *
 * Unlike `tryDeserializeEmbeddingVector`, this does NOT re-check L2 normalization or finiteness;
 * callers that read untrusted blobs directly from storage should either validate once at load
 * time or call `isValidUnitEmbeddingVector(vec)`.
 */
export function tryViewAlignedEmbeddingVector(
  blob: unknown,
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): Float32Array | null {
  if (!blob || !(blob instanceof Uint8Array || Buffer.isBuffer(blob))) {
    return null
  }

  const expectedByteLength =
    expectedDimensions === SEMANTIC_EMBEDDING_DIMENSIONS
      ? SEMANTIC_EMBEDDING_BYTE_LENGTH
      : expectedDimensions * 4

  if (blob.byteLength !== expectedByteLength) {
    return null
  }

  try {
    if ((blob.byteOffset & 3) === 0) {
      return new Float32Array(blob.buffer, blob.byteOffset, expectedDimensions)
    }

    const copy = new Uint8Array(expectedByteLength)
    copy.set(new Uint8Array(blob.buffer, blob.byteOffset, expectedByteLength))
    return new Float32Array(copy.buffer, copy.byteOffset, expectedDimensions)
  } catch {
    return null
  }
}

/**
 * 4-way unrolled dot product with zero per-element bounds/nullish overhead.
 * Supports scanning directly into a packed contiguous Float32Array via `offsetB`.
 */
export function fastDotProduct(a: Float32Array, b: Float32Array, offsetB = 0): number {
  const n = a.length
  if (offsetB < 0 || offsetB >= b.length) {
    return 0
  }
  const safeN = offsetB + n <= b.length ? n : Math.min(n, b.length - offsetB)
  const limit = safeN - (safeN & 3)
  let s0 = 0
  let s1 = 0
  let s2 = 0
  let s3 = 0
  let i = 0
  let j = offsetB
  for (; i < limit; i += 4, j += 4) {
    s0 += a[i]! * b[j]!
    s1 += a[i + 1]! * b[j + 1]!
    s2 += a[i + 2]! * b[j + 2]!
    s3 += a[i + 3]! * b[j + 3]!
  }
  let sum = s0 + s1 + s2 + s3
  for (; i < safeN; i++, j++) {
    sum += a[i]! * b[j]!
  }
  return sum
}

export function deserializeEmbeddingVector(
  blob: Buffer | Uint8Array,
  expectedDimensions = SEMANTIC_EMBEDDING_DIMENSIONS
): Float32Array {
  const result = tryDeserializeEmbeddingVector(blob, expectedDimensions)
  if (!result) {
    const expectedByteLength =
      expectedDimensions === SEMANTIC_EMBEDDING_DIMENSIONS
        ? SEMANTIC_EMBEDDING_BYTE_LENGTH
        : expectedDimensions * 4
    if (blob.byteLength !== expectedByteLength) {
      throw new Error(
        `Corrupt embedding blob byte length: expected ${expectedByteLength} bytes, got ${blob.byteLength}`
      )
    }
    // Re-run validate to produce exact error for tests expecting throw
    const copy = new Uint8Array(blob.byteLength)
    copy.set(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength))
    const vector = new Float32Array(copy.buffer, copy.byteOffset, expectedDimensions)
    validateEmbeddingVector(vector, expectedDimensions)
    return vector
  }
  return result
}

export function isObservationTimestampMatching(
  observedMtimeMs: number | null,
  recordedMtimeMs: number | null
): boolean {
  if (observedMtimeMs === null && recordedMtimeMs === null) {
    return true
  }
  if (observedMtimeMs === null || recordedMtimeMs === null) {
    // Conservative null matching: one null and one non-null is an unambiguous mismatch
    return false
  }
  // Stage 2B precision contract:
  // If discovery expectation was recorded as an integer (e.g. truncated precision),
  // tolerate differences strictly within 1.0 ms (|observed - recorded| < 1.0 ms).
  // If recorded has fractional milliseconds, exact comparison is enforced.
  if (Number.isInteger(recordedMtimeMs)) {
    return Math.abs(observedMtimeMs - recordedMtimeMs) < 1.0
  }
  return observedMtimeMs === recordedMtimeMs
}

const CANONICAL_REVISION_REGEX = /^(semrev|rev):(\d+):(\d+):([^:]+):([0-9a-f]{64})$/i

export interface SemanticEmbeddingCompatibilityRecord {
  readonly discoveryObservationId: number
  readonly discoveryByteSize: number
  readonly filesystemMtimeMs: number | null
  readonly activeHash: string | null
  readonly contentSha256: string
  readonly contentRevision: string
  readonly observedByteSize: number
  readonly observedMtimeMs: number | null
}

/**
 * Canonically validates a semantic embedding record's provenance, byte size,
 * Stage 2B timestamp precision policy, content_revision structure, and active hash.
 */
export function isSemanticEmbeddingRecordCompatible(
  record: SemanticEmbeddingCompatibilityRecord
): boolean {
  if (record.observedByteSize !== record.discoveryByteSize) {
    return false
  }
  if (!isObservationTimestampMatching(record.observedMtimeMs, record.filesystemMtimeMs)) {
    return false
  }
  if (
    record.activeHash !== null &&
    record.activeHash.toLowerCase() !== record.contentSha256.toLowerCase()
  ) {
    return false
  }

  const match = CANONICAL_REVISION_REGEX.exec(record.contentRevision)
  if (!match) {
    return false
  }

  const [, , obsIdStr, byteSizeStr, mtimeStr, sha256Str] = match
  if (obsIdStr !== String(record.discoveryObservationId)) {
    return false
  }
  if (byteSizeStr !== String(record.observedByteSize)) {
    return false
  }
  if (sha256Str?.toLowerCase() !== record.contentSha256.toLowerCase()) {
    return false
  }

  if (record.observedMtimeMs === null) {
    if (mtimeStr !== 'null') {
      return false
    }
  } else {
    if (!mtimeStr || mtimeStr === 'null') {
      return false
    }
    const parsedMtime = Number(mtimeStr)
    if (!Number.isFinite(parsedMtime) || parsedMtime !== record.observedMtimeMs) {
      return false
    }
    if (!isObservationTimestampMatching(parsedMtime, record.filesystemMtimeMs)) {
      return false
    }
  }

  return true
}
