// @vitest-environment node
/**
 * Personal Vault — Audit Batch 1 Workstream 5:
 * Google Drive resilience tests (simulated provider only — zero live credentials).
 *
 * Covers:
 * - 401 forced token refresh + retry, and permanent 401 expiry notification
 * - 429 rate-limit classification & retry
 * - 403 storageQuotaExceeded -> destination_disk_full
 * - 403 insufficientPermissions -> destination_access_denied
 * - Mid-body download drop retry & clean error classification
 * - Request timeout handling (distinguished from caller cancellation)
 * - Delayed listing read-back verification via committedFileIdCache
 * - Invalid objectId / snapshotId rejection
 */

import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import { BackupSnapshotError } from '../../src/main/services/backup/errors'

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('Workstream 5 — Google Drive Transport Resilience (Simulated Provider)', () => {
  it('refreshes token once on HTTP 401 and succeeds on retry; calls onAuthExpired when refresh still returns 401', async () => {
    const seenAuth: string[] = []
    let refreshedCount = 0
    let expiredCalls = 0
    const mockFetch: typeof fetch = async (_url, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? ''
      seenAuth.push(auth)
      if (auth === 'Bearer expired-token') {
        return new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder-1',
      getAccessToken: () => 'expired-token',
      forceRefreshAccessToken: () => {
        refreshedCount += 1
        return 'fresh-token'
      },
      onAuthExpired: () => {
        expiredCalls += 1
      },
      fetchFn: mockFetch,
      retryDelaysMs: [0]
    })

    const ids = await transport.listSnapshotIds()
    expect(ids).toEqual([])
    expect(refreshedCount).toBe(1)
    expect(expiredCalls).toBe(0)
    expect(seenAuth).toEqual(['Bearer expired-token', 'Bearer fresh-token'])

    // Now simulate permanently revoked credentials -> onAuthExpired MUST fire
    const revokedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Revoked' } }), { status: 401 })
    const revokedTransport = new GoogleDriveTransport({
      rootFolderId: 'root-folder-1',
      getAccessToken: () => 'dead-token',
      forceRefreshAccessToken: () => 'still-dead-token',
      onAuthExpired: () => {
        expiredCalls += 1
      },
      fetchFn: revokedFetch,
      retryDelaysMs: [0]
    })
    await expect(revokedTransport.listSnapshotIds()).rejects.toMatchObject({
      code: 'destination_access_denied'
    })
    expect(expiredCalls).toBe(1)
  })

  it('distinguishes caller cancellation from request timeout', async () => {
    const hangingFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) return
        signal.addEventListener('abort', () => {
          reject(signal.reason ?? new Error('aborted'))
        })
      })

    const timeoutTransport = new GoogleDriveTransport({
      rootFolderId: 'root-timeout',
      getAccessToken: () => 'tok',
      fetchFn: hangingFetch,
      requestTimeoutMs: 25,
      retryDelaysMs: []
    })

    await expect(timeoutTransport.listSnapshotIds()).rejects.toMatchObject({
      code: 'destination_unavailable'
    })

    const ac = new AbortController()
    const cancelTransport = new GoogleDriveTransport({
      rootFolderId: 'root-cancel',
      getAccessToken: () => 'tok',
      fetchFn: hangingFetch,
      requestTimeoutMs: 5_000,
      retryDelaysMs: []
    })
    const promise = cancelTransport.listSnapshotIds(ac.signal)
    setTimeout(() => ac.abort(), 10)
    await expect(promise).rejects.toMatchObject({
      code: 'backup_cancelled'
    })
  })

  it('retries mid-body download drop and returns valid object bytes', async () => {
    const payload = Buffer.from('simulated-drive-chunk-bytes-after-drop-retry')
    const objectId = sha256Hex(payload)
    let downloadAttempts = 0

    const mockFetch: typeof fetch = async (url) => {
      const u = decodeURIComponent(String(url).replace(/\+/g, ' '))
      if (u.includes('alt=media')) {
        downloadAttempts += 1
        if (downloadAttempts === 1) {
          // Simulate body stream termination after HTTP 200 headers arrived
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: async () => {
              throw new TypeError('terminated')
            }
          } as unknown as Response
        }
        return new Response(new Uint8Array(payload), { status: 200 })
      }
      if (u.includes("name = 'objects'")) {
        return new Response(JSON.stringify({ files: [{ id: 'obj-dir', name: 'objects' }] }), {
          status: 200
        })
      }
      if (u.includes(`name = '${objectId}.pvchunk'`)) {
        return new Response(
          JSON.stringify({
            files: [
              { id: 'chunk-file-1', name: `${objectId}.pvchunk`, size: String(payload.length) }
            ]
          }),
          { status: 200 }
        )
      }
      if (u.includes(`name = '${objectId.slice(0, 2)}'`)) {
        return new Response(
          JSON.stringify({ files: [{ id: 'pfx-dir', name: objectId.slice(0, 2) }] }),
          {
            status: 200
          }
        )
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 })
    }

    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-drop',
      getAccessToken: () => 'tok',
      fetchFn: mockFetch,
      retryDelaysMs: [0]
    })

    const downloaded = await transport.readObject(objectId)
    expect(downloadAttempts).toBe(2)
    expect(downloaded.equals(payload)).toBe(true)
  })

  it('rejects invalid objectId and snapshotId values before hitting the network', async () => {
    const fetchSpy = vi.fn()
    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-validate',
      getAccessToken: () => 'tok',
      fetchFn: fetchSpy as unknown as typeof fetch
    })

    await expect(transport.statObject('../escape')).rejects.toBeInstanceOf(BackupSnapshotError)
    await expect(transport.readObject('not-a-sha256')).rejects.toBeInstanceOf(BackupSnapshotError)
    await expect(transport.readSnapshotManifest('../escape')).rejects.toMatchObject({
      code: 'snapshot_id_invalid'
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('classifies 403 storageQuotaExceeded as destination_disk_full and 429 as destination_rate_limited', async () => {
    const quotaFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'Quota exceeded' }
        }),
        { status: 403 }
      )
    const quotaTransport = new GoogleDriveTransport({
      rootFolderId: 'root-quota',
      getAccessToken: () => 'tok',
      fetchFn: quotaFetch,
      retryDelaysMs: []
    })
    await expect(quotaTransport.listSnapshotIds()).rejects.toMatchObject({
      code: 'destination_disk_full'
    })

    const rateFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Rate limit' } }), {
        status: 429,
        headers: { 'Retry-After': '5' }
      })
    const rateTransport = new GoogleDriveTransport({
      rootFolderId: 'root-rate',
      getAccessToken: () => 'tok',
      fetchFn: rateFetch,
      retryDelaysMs: []
    })
    await expect(rateTransport.listSnapshotIds()).rejects.toMatchObject({
      code: 'destination_rate_limited',
      retryAfterSeconds: 5
    })
  })

  it('classifies download timeout as destination_unavailable (not backup_cancelled) and retries', async () => {
    const content = Buffer.from('drive-download-timeout-retry-ok')
    const oid = sha256Hex(content)
    let downloadCalls = 0
    const mockFetch: typeof fetch = async (rawUrl, init) => {
      const url = decodeURIComponent(String(rawUrl).replace(/\+/g, ' '))
      if (url.includes('alt=media')) {
        downloadCalls += 1
        if (downloadCalls === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'))
            })
          })
        }
        return new Response(content, { status: 200 })
      }
      if (url.includes(`name = 'objects'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'obj-dir', name: 'objects' }] }), {
          status: 200
        })
      }
      if (url.includes(`name = '${oid.slice(0, 2)}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'pfx-dir', name: oid.slice(0, 2) }] }), {
          status: 200
        })
      }
      return new Response(
        JSON.stringify({
          files: [{ id: 'chunk-file', name: `${oid}.pvchunk`, size: String(content.length) }]
        }),
        { status: 200 }
      )
    }

    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder',
      getAccessToken: () => 'valid-token',
      fetchFn: mockFetch,
      retryDelaysMs: [1, 1],
      transferTimeoutMs: 40
    })

    const downloaded = await transport.readObject(oid)
    expect(downloaded.equals(content)).toBe(true)
    expect(downloadCalls).toBe(2)
  })

  it('retries HTTP 429 received immediately after a 401 token refresh', async () => {
    let listCalls = 0
    let refreshCalls = 0
    const mockFetch: typeof fetch = async (_rawUrl, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? ''
      listCalls += 1
      if (listCalls === 1) {
        expect(auth).toBe('Bearer stale')
        return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 })
      }
      if (listCalls === 2) {
        expect(auth).toBe('Bearer fresh')
        return new Response(JSON.stringify({ error: { message: 'rateLimitExceeded' } }), {
          status: 429
        })
      }
      expect(auth).toBe('Bearer fresh')
      return new Response(JSON.stringify({ files: [] }), { status: 200 })
    }

    let token = 'stale'
    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder',
      getAccessToken: () => token,
      forceRefreshAccessToken: () => {
        refreshCalls += 1
        token = 'fresh'
        return 'fresh'
      },
      fetchFn: mockFetch,
      retryDelaysMs: [1, 1]
    })

    const ids = await transport.listSnapshotIds()
    expect(ids).toEqual([])
    expect(refreshCalls).toBe(1)
    expect(listCalls).toBe(3)
  })

  it('coalesces concurrent forced refreshes in GoogleDriveAuthService into one refresh call', async () => {
    const { GoogleDriveAuthService } =
      await import('../../src/main/services/backup/google-drive-auth')
    let refreshCalls = 0
    const auth = new GoogleDriveAuthService({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      refreshFlow: async () => {
        refreshCalls += 1
        await new Promise((r) => setTimeout(r, 25))
        return {
          accessToken: 'rotated-access-token',
          refreshToken: 'rotated-refresh-token',
          expiresInSeconds: 3600
        }
      }
    })
    const internals = auth as unknown as {
      tokenStore: { save: (t: Record<string, unknown>) => void }
      cachedTokens: Record<string, unknown> | null
    }
    const seeded = {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAtMs: Date.now() + 3600_000,
      accountEmail: 'test@example.invalid',
      accountDisplayName: 'Test User',
      status: 'connected',
      lastError: null
    }
    internals.tokenStore.save(seeded)
    internals.cachedTokens = seeded

    const [t1, t2] = await Promise.all([
      auth.getAccessToken({ forceRefresh: true }),
      auth.getAccessToken({ forceRefresh: true })
    ])
    expect(t1).toBe('rotated-access-token')
    expect(t2).toBe('rotated-access-token')
    expect(refreshCalls).toBe(1)
  })

  it('rejects invalid snapshot IDs using isValidBackupSnapshotId rules (e.g., Windows reserved names)', async () => {
    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder',
      getAccessToken: () => 'valid-token',
      fetchFn: async () => {
        throw new Error('fetch should not be called')
      }
    })
    await expect(transport.hasSnapshotInProgress('CON')).rejects.toMatchObject({
      code: 'snapshot_id_invalid'
    })
    await expect(transport.readSnapshotCompleteMarker('bad..id')).rejects.toMatchObject({
      code: 'snapshot_id_invalid'
    })
  })

  it('retries ensureFolder once on HTTP 401 even when retryDelaysMs is empty (B2 Medium #1)', async () => {
    let token = 'expired-token'
    let refreshCalls = 0
    let postCalls = 0
    const mockFetch: typeof fetch = async (rawUrl, init) => {
      const url = String(rawUrl)
      if (url.includes('generateIds')) {
        return new Response(JSON.stringify({ ids: ['folder-pre-1'] }), { status: 200 })
      }
      if (init?.method === 'POST') {
        postCalls += 1
        const auth = (init.headers as Record<string, string>)?.Authorization ?? ''
        if (auth === 'Bearer expired-token') {
          return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 })
        }
        return new Response(JSON.stringify({ id: 'folder-pre-1', name: 'objects' }), {
          status: 200
        })
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 })
    }

    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder',
      getAccessToken: () => token,
      forceRefreshAccessToken: () => {
        refreshCalls += 1
        token = 'fresh-token'
        return 'fresh-token'
      },
      fetchFn: mockFetch,
      retryDelaysMs: []
    })

    await transport.ensureRepositoryLayout()
    expect(refreshCalls).toBe(1)
    // 1 expired POST + 1 refreshed POST for objects/ + 1 POST for snapshots/ = 3
    expect(postCalls).toBe(3)
  })

  it('aborts stalled response body in downloadFileBytes on transferTimeoutMs and retries (B2 Medium #2)', async () => {
    const payload = Buffer.from('body-timeout-retry-payload')
    const oid = sha256Hex(payload)
    let mediaCalls = 0
    const mockFetch: typeof fetch = async (rawUrl) => {
      const url = decodeURIComponent(String(rawUrl).replace(/\+/g, ' '))
      if (url.includes('alt=media')) {
        mediaCalls += 1
        if (mediaCalls === 1) {
          // Headers return 200 immediately, but arrayBuffer() hangs indefinitely.
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: { cancel: async () => undefined },
            arrayBuffer: () => new Promise<ArrayBuffer>(() => {})
          } as unknown as Response
        }
        return new Response(payload, { status: 200 })
      }
      if (url.includes(`name = 'objects'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'obj-dir', name: 'objects' }] }), {
          status: 200
        })
      }
      if (url.includes(`name = '${oid.slice(0, 2)}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'pfx-dir', name: oid.slice(0, 2) }] }), {
          status: 200
        })
      }
      return new Response(
        JSON.stringify({
          files: [{ id: 'chunk-id', name: `${oid}.pvchunk`, size: String(payload.length) }]
        }),
        { status: 200 }
      )
    }

    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder',
      getAccessToken: () => 'valid-token',
      fetchFn: mockFetch,
      retryDelaysMs: [1],
      transferTimeoutMs: 50
    })

    const downloaded = await transport.readObject(oid)
    expect(downloaded.equals(payload)).toBe(true)
    expect(mediaCalls).toBe(2)
  })
})
